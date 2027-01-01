/**
 * `dogwood-ts/postgres`: an engine whose history lives in PostgreSQL, shared
 * by every process that points at the same tables.
 *
 * Import this entry point only where you use it. The main entry point never
 * loads it, and neither of them imports `pg`: you hand in your own `pg.Pool`.
 *
 * ```ts
 * import pg from 'pg';
 * import { PostgresEngine } from 'dogwood-ts/postgres';
 *
 * const engine = new PostgresEngine({ policies, schema, eventSchema }, { pool: new pg.Pool({ ... }) });
 * await engine.migrate();                       // once per deploy; idempotent
 * const outcome = await engine.process(event);  // never rejects; act only on decision.allowed === true
 * ```
 */
import { Engine, engineCore, type EngineCore, type Options, type Outcome } from './engine.ts';
import type { UNVALIDATED } from './internal/unvalidated.ts';
import { KeyedQueue } from './keyed-queue.ts';
import { DogwoodError } from './lexer.ts';
import { CommitOutcomeUnknownError, PostgresStore, storeDefinition, type MigrateOptions, type PgPool, type PruneOptions, type PruneResult, type StoredEvent } from './postgres-store.ts';
import type { Event } from './trace.ts';

export { CommitOutcomeUnknownError, MIN_SERVER_VERSION, PostgresStore, SCHEMA_VERSION } from './postgres-store.ts';
export type { MigrateOptions, PgClient, PgPool, PgResult, PostgresRecordRequest, PostgresRecordResult, PostgresStoreOptions, PruneOptions, PruneResult, StoredEvent } from './postgres-store.ts';
export { EVENT_FORMAT, decodeEvent, encodeEvent } from './codec.ts';
export { KeyedQueue } from './keyed-queue.ts';

/**
 * Engine options for the Postgres engine. `store` is not accepted (the store
 * is Postgres) and neither is `monotonicTime`: the database stamps every
 * event and a key's clock never runs backwards.
 */
export type PostgresEngineOptions = Omit<Options, 'store' | 'monotonicTime'>;

export interface PostgresOptions {
  /** Your `pg.Pool`, connected to the primary. The engine never creates connections itself. */
  pool: PgPool;
  /** Schema holding the tables. Must exist. Default `public`. */
  schema?: string;
  /** Table name prefix. Default `dogwood_`. */
  prefix?: string;
  /**
   * Milliseconds to wait for a key before denying. It bounds each of the two
   * waits: in this process's queue for the key (`queueLocally`), and then for
   * the key's lock in the database. Default: no bound on the first, and the
   * connection's own `lock_timeout` on the second.
   */
  lockTimeoutMs?: number;
  /**
   * Queue calls for the same key inside this process, so that a busy key
   * holds one pooled connection here instead of one per waiting call. The
   * database lock is taken either way; this only saves connections.
   * Default true.
   */
  queueLocally?: boolean;
}

export interface PostgresOutcome extends Outcome {
  /** The timestamp the database gave the event, in seconds. Present when `recorded`. */
  ts?: number;
  /** The event's position in its key's history. Present when `recorded`. */
  seq?: number;
  /**
   * COMMIT was sent and not confirmed: the event may or may not be in
   * history. `recorded` is false and any decision is a deny.
   */
  commitUnknown?: true;
  /**
   * Nothing was recorded or decided by this call: an earlier call with the
   * same idempotency key already was, and this is its timestamp, sequence
   * and decision.
   */
  replayed?: true;
}

export interface ProcessOptions {
  /**
   * Makes a retry safe. Printable ASCII, 1 to 128 characters; choose one per
   * logical event (a request id) and send it again with the same event when
   * you retry, typically after `commitUnknown`. If that partition key's
   * history already holds an event recorded under it, the call records and
   * decides nothing and returns what the first call committed, marked
   * `replayed`. The same key with a different event is refused. It is
   * remembered for as long as the event itself is kept (`max_horizon`).
   */
  idempotencyKey?: string;
}

/**
 * An engine over a Postgres history store. Several instances, in one process
 * or many, share one history and decide as if they were one.
 */
export class PostgresEngine {
  /** The store. Exposed for audit reads (`store.read`) and operations. */
  readonly store: PostgresStore;
  private core: EngineCore;
  private queue: KeyedQueue | null;
  private maxWaitMs: number | undefined;

  /**
   * Throws if the policies, schemas or store options are invalid. Touches no database.
   * `internal` is for this package's conformance tests, as for `Engine`; see `internal/unvalidated.ts`.
   */
  constructor(options: PostgresEngineOptions, postgres: PostgresOptions, internal?: typeof UNVALIDATED) {
    const given = options as Options;
    if (given.store !== undefined) throw new DogwoodError('the Postgres engine has its own store; do not pass `store`');
    if (given.monotonicTime !== undefined) throw new DogwoodError('`monotonicTime` does not apply: the database stamps events and a key\'s clock never runs backwards');
    this.core = engineCore(new Engine(options, internal));
    this.store = new PostgresStore({
      pool: postgres?.pool,
      schema: postgres.schema,
      prefix: postgres.prefix,
      lockTimeoutMs: postgres.lockTimeoutMs,
      definition: storeDefinition(this.core),
    });
    this.queue = postgres.queueLocally === false ? null : new KeyedQueue();
    this.maxWaitMs = postgres.lockTimeoutMs;
  }

  /** Create or upgrade the tables and bind them to this engine's event schema. Idempotent. */
  migrate(options?: MigrateOptions): Promise<void> {
    return this.store.migrate(options);
  }

  /** The canonical partition key `ev` would be filed under. Throws if the event does not conform. */
  keyOf(ev: Event): string {
    const a = this.core.admit({ ...ev, ts: 0 });
    if ('refused' in a) throw new DogwoodError(a.refused.reason ?? 'event refused');
    return a.key;
  }

  /** The stored history of one partition key (`keyOf`), oldest first. For audit, not for deciding. */
  history(key: string): Promise<StoredEvent[]> {
    return this.store.read(key);
  }

  /**
   * Observe one event. Decision kinds get a verdict.
   *
   * The event's own `ts` is ignored: the database stamps it. The promise
   * never rejects: any failure (no connection, lock timeout, a failed or
   * unconfirmed commit, a store bound to another schema) is a refusal, and
   * for a decision kind a deny, with the reason. `decision.allowed === true`
   * is only ever returned after the database confirmed the commit.
   *
   * Information providers, synchronous or asynchronous, are asked inside the
   * transaction, while the key's lock is held: every other decision on that
   * partition key, in any process, waits until this one has its answers or
   * the providers' time budgets (`providers.timeoutMs`) run out. A provider
   * that fails or runs out of time denies the request, and the denied
   * request is recorded, exactly as `Engine.processAsync` records it.
   */
  async process(ev: Event, options?: ProcessOptions): Promise<PostgresOutcome> {
    const deny = (reason: string): PostgresOutcome => ({ recorded: false, reason, decision: { allowed: false, rules: [], errors: [reason] } });
    let reject: (reason: string) => Outcome = deny;
    try {
      // The client's timestamp takes no part in anything, including the conformance check.
      const a = this.core.admit({ ...ev, ts: 0 });
      if ('refused' in a) return a.refused;
      reject = a.reject;
      const idempotencyKey = options?.idempotencyKey;
      const work = () => this.store.record({
        key: a.key, event: ev, retention: this.core.retention,
        decide: a.decision ? (window, e) => this.core.decide(window, e) : null,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      });
      const r = await (this.queue ? this.queue.run(a.key, work, this.maxWaitMs) : work());
      if (!r.recorded) return reject(r.reason);
      return { recorded: true, ts: r.ts, seq: r.seq, ...(r.decision ? { decision: r.decision } : {}), ...(r.replayed ? { replayed: true } : {}) };
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      return e instanceof CommitOutcomeUnknownError ? { ...reject(reason), commitUnknown: true } : reject(reason);
    }
  }

  /**
   * Delete events that `max_horizon` has expired from keys that are not being
   * written to. Run it periodically. Without a `max_horizon` it deletes nothing.
   */
  prune(options?: PruneOptions): Promise<PruneResult> {
    return this.store.prune(this.core.retention.maxHorizon, options);
  }
}
