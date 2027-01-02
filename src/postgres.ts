/**
 * `@shelnutt2/dogwood-ts/postgres`: an engine whose history lives in PostgreSQL, shared
 * by every process that points at the same tables.
 *
 * Import this entry point only where you use it. The main entry point never
 * loads it, and neither of them imports `pg`: you hand in your own `pg.Pool`.
 *
 * ```ts
 * import pg from 'pg';
 * import { PostgresEngine } from '@shelnutt2/dogwood-ts/postgres';
 *
 * const engine = new PostgresEngine({ policies, schema, eventSchema }, { pool: new pg.Pool({ ... }) });
 * await engine.migrate();                       // once per deploy; idempotent
 * const outcome = await engine.process(event);  // never rejects; act only on decision.allowed === true, and check outcome.recorded
 * ```
 */
import { Engine, engineCore, notifyRefused, type Admission, type EngineCore, type GapRequest, type Options, type Outcome } from './engine.ts';
import { EngineLimitError, messageOf } from './errors.ts';
import type { PlanReport } from './incremental.ts';
import { KeyedQueue } from './keyed-queue.ts';
import { DogwoodError } from './lexer.ts';
import { hasOwn, own, ownCopy } from './own.ts';
import { CommitOutcomeUnknownError, DEFAULT_MAX_REPLAY_AGE_SECONDS, GapNotRecordedError, PostgresStore, fingerprintOf, storeDefinition, type MigrateOptions, type PendingGap, type PgPool, type PruneOptions, type PruneResult, type StoredEvent } from './postgres-store.ts';
import { STORE_WIDE, type GapFilter, type HistoryGap } from './store.ts';
import type { Event } from './trace.ts';
import type { WindowCacheOptions } from './window-cache.ts';

export { CommitOutcomeUnknownError, DEFAULT_MAX_PENDING_GAPS, DEFAULT_MAX_REPLAY_AGE_SECONDS, GapNotRecordedError, MIN_SERVER_VERSION, PostgresStore, SCHEMA_VERSION } from './postgres-store.ts';
export type { MigrateOptions, PendingGap, PgClient, PgPool, PgResult, PostgresRecordRequest, PostgresRecordResult, PostgresStoreOptions, PruneOptions, PruneResult, StoredEvent } from './postgres-store.ts';
export { MAX_KEY_LENGTH, STORE_WIDE } from './store.ts';
export type { WindowCacheOptions, WindowCacheStats } from './window-cache.ts';
export { EVENT_FORMAT, decodeEvent, encodeEvent } from './codec.ts';
export { KeyedQueue } from './keyed-queue.ts';
export type { KeyedQueueLimits } from './keyed-queue.ts';
export type { GapFilter, HistoryGap } from './store.ts';

/**
 * Engine options for the Postgres engine. `store` is not accepted (the store
 * is Postgres) and neither is `monotonicTime`: the database stamps every
 * event and a key's clock never runs backwards.
 */
export type PostgresEngineOptions = Omit<Options, 'store' | 'monotonicTime'>;

/** What `onClockSkew` is told. */
export interface ClockSkew {
  /** The partition key whose clock is ahead. */
  key: string;
  /** Seconds the key's clock is ahead of the database clock. */
  aheadSeconds: number;
  /** The timestamp the event was given: the key's clock. */
  ts: number;
}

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
   * Milliseconds the write of a gap waits for its key's lock in the database.
   * A gap is the record that a history event was lost, so it is given longer
   * than a decision. Default: ten times `lockTimeoutMs`, or the connection's
   * own `lock_timeout` when that is not set.
   */
  gapLockTimeoutMs?: number;
  /**
   * Most partition keys whose gap this engine keeps pending: a gap that
   * could not be written to the database yet (`pendingGaps()`). Default
   * 10000. One that does not fit is not dropped: it becomes the pending
   * store-wide gap, and this engine denies every key until that is written;
   * once written, every engine does, until it is acknowledged or ages out.
   */
  maxPendingGaps?: number;
  /**
   * Queue calls for the same key inside this process, so that a busy key
   * holds one pooled connection here instead of one per waiting call. The
   * database lock is taken either way; this only saves connections. The
   * queue is bounded by the engine options `maxPendingPerKey` and
   * `maxPending`: a call beyond them is refused (and denied) at once.
   * Default true.
   */
  queueLocally?: boolean;
  /**
   * How old a stored allow an idempotency-key replay may return, in seconds
   * on the database clock. Default 300. An older one is answered with a deny
   * (`code: 'stale-replay'`). A positive, finite number: there is no way to
   * replay an allow for ever. The age is not compared with `max_horizon`; a
   * value above it replays an allow whose history has since been dropped,
   * for as long as the event's own row is kept.
   */
  maxReplayAgeSeconds?: number;
  /**
   * How far a key's clock may be ahead of the database clock before
   * `onClockSkew` is called, in seconds. Default 60.
   */
  clockSkewToleranceSeconds?: number;
  /**
   * Called when an event was stamped with a key clock more than
   * `clockSkewToleranceSeconds` ahead of the database clock: the database
   * clock ran ahead at some point and has come back, and that key's time
   * stands still until it catches up. Verdicts are not changed; this is the
   * signal to look at the database's clock. What it throws is ignored.
   */
  onClockSkew?: (skew: ClockSkew) => void;
  /**
   * The per-process cache of decoded windows, which is also what temporal
   * conditions are evaluated incrementally from: with it, a decision on a key
   * this process decided last does not read the key's history again. It is
   * checked against the database inside every transaction, so engines sharing
   * a store stay correct, and it holds events only: a key's gap, clock and
   * limits are read from the database by every call (docs/incremental.md).
   * Default: on, at most 200000 events and 128 MiB of stored events over at
   * most 5000 keys, least recently used dropped first. No key is too large
   * to cache. `false`: every decision reads and rescans its key's window.
   */
  cache?: false | WindowCacheOptions;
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
   * same idempotency key already was, and this is its timestamp and
   * sequence. `decision` is the stored decision, unless that was an allow
   * this engine may no longer repeat: then it is a deny with the code
   * `stale-replay`.
   */
  replayed?: true;
  /** The key's clock is this many seconds ahead of the database clock (see `onClockSkew`). Present when it is more than zero. */
  clockAheadSeconds?: number;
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
   *
   * A stored allow is repeated only if this engine has the same policies,
   * schemas and verdict-changing options as the one that made it, it is no
   * older than `maxReplayAgeSeconds`, and the key has no open gap; otherwise
   * the replay is answered with a deny (`code: 'stale-replay'`).
   *
   * The idempotency key must be chosen by the trusted caller (the gateway),
   * never by the party being authorized: whoever can choose it can ask for
   * an earlier allow of the same event again without a new decision.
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
  /** What this engine decides with, as stored with each decision. */
  private policy: string;
  private maxReplayAgeSeconds: number;
  private skewTolerance: number;
  private onClockSkew: PostgresOptions['onClockSkew'];
  private planned: PlanReport;
  private closed = false;

  /** Throws if the policies, schemas or store options are invalid. Touches no database. */
  constructor(options: PostgresEngineOptions, postgres: PostgresOptions) {
    // Own properties only, read once.
    if (own(options as Options, 'store') !== undefined) throw new DogwoodError('the Postgres engine has its own store; do not pass `store`');
    if (own(options as Options, 'monotonicTime') !== undefined) throw new DogwoodError('`monotonicTime` does not apply: the database stamps events and a key\'s clock never runs backwards');
    const p = ownCopy(postgres, ['pool', 'schema', 'prefix', 'lockTimeoutMs', 'gapLockTimeoutMs', 'maxPendingGaps', 'queueLocally', 'maxReplayAgeSeconds', 'clockSkewToleranceSeconds', 'onClockSkew', 'cache']);
    const seconds = (v: number | undefined, fallback: number, name: string): number => {
      if (v === undefined) return fallback;
      if (typeof v !== 'number' || Number.isNaN(v) || v < 0) throw new DogwoodError(`${name} must be a non-negative number`);
      return v;
    };
    this.maxReplayAgeSeconds = seconds(p.maxReplayAgeSeconds, DEFAULT_MAX_REPLAY_AGE_SECONDS, 'maxReplayAgeSeconds');
    if (!(this.maxReplayAgeSeconds > 0) || !Number.isFinite(this.maxReplayAgeSeconds)) throw new DogwoodError('maxReplayAgeSeconds must be a positive, finite number of seconds');
    this.skewTolerance = seconds(p.clockSkewToleranceSeconds, 60, 'clockSkewToleranceSeconds');
    if (p.onClockSkew !== undefined && typeof p.onClockSkew !== 'function') throw new DogwoodError('onClockSkew must be a function');
    this.onClockSkew = p.onClockSkew;
    // Gaps and the other store-side refusals are this class's to handle: the inner engine is only the gate and the decision step.
    const inner = { ...ownCopy(options as Options, ENGINE_KEYS) };
    const engine = new Engine(inner);
    this.core = engineCore(engine);
    const plan = engine.plan();
    // Without the cache the store keeps no index: every temporal condition rescans the window it is handed.
    this.planned = p.cache !== false ? plan : {
      ...plan,
      conditions: plan.conditions.map((c) => ({ ...c, mode: 'rescan' as const, reason: 'the window cache is off, so no index is kept', operators: [] })),
      indexes: [],
      summary: { conditions: plan.conditions.length, indexed: 0, enumerating: 0, partial: 0, rescan: plan.conditions.length },
    };
    this.store = new PostgresStore({
      pool: p.pool, schema: p.schema, prefix: p.prefix, lockTimeoutMs: p.lockTimeoutMs, gapLockTimeoutMs: p.gapLockTimeoutMs, maxPendingGaps: p.maxPendingGaps,
      definition: storeDefinition(this.core), ...(p.cache === undefined ? {} : { cache: p.cache }),
    });
    this.policy = fingerprintOf(this.core.verdictOptions);
    this.queue = p.queueLocally === false ? null : new KeyedQueue({ maxPerKey: this.core.maxPendingPerKey, maxTotal: this.core.maxPending });
    this.maxWaitMs = p.lockTimeoutMs;
  }

  /**
   * How each temporal condition is evaluated when its key's window is cached,
   * as `Engine.plan()` reports it. With `cache: false`, and for a decision
   * whose window had to be read from the database, the store keeps no index
   * and every condition rescans.
   */
  plan(): PlanReport {
    return structuredClone(this.planned);
  }

  /** Create or upgrade the tables and bind them to this engine's event schema. Idempotent. */
  migrate(options?: MigrateOptions): Promise<void> {
    return this.store.migrate(options);
  }

  /** The canonical partition key `ev` would be filed under. Throws if the event does not conform. */
  keyOf(ev: Event): string {
    const a = this.core.admit(ev, 0);
    if (hasOwn(a, 'refused')) throw new DogwoodError(own(a.refused, 'reason') ?? 'event refused');
    return a.key;
  }

  /** The stored history of one partition key (`keyOf`), oldest first. For audit, not for deciding. */
  history(key: string): Promise<StoredEvent[]> {
    return this.store.read(key);
  }

  /**
   * Observe one event. Decision kinds get a verdict.
   *
   * The event is copied on entry and only the copy is checked, stored and
   * decided; its own `ts` is ignored: the database stamps it. The promise
   * never rejects: any failure (a malformed event, no connection, lock
   * timeout, a failed or unconfirmed commit, a store bound to another
   * schema) is a refusal, and for a decision kind a deny, with the reason.
   * `decision.allowed === true` is only ever returned after the database
   * confirmed the commit.
   *
   * A refused history-only event leaves a gap on its partition key, recorded
   * in the database in a transaction of its own (`gap` in the outcome): with
   * `onHistoryGap: 'deny'`, the default, every engine sharing the store
   * denies decisions on that key until the gap clears. If the gap cannot be
   * recorded now (no connection, the key's lock not had in time), the
   * outcome says so in `gapError`, with `pending: true`: this engine keeps
   * the gap, denies every decision on the key (`code: 'history-gap'`), and
   * writes it first in the next transaction it gets on the key, or from its
   * background retry, whichever comes first. Until it is written, another
   * engine on the store does not know of it (docs/stores.md).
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
    let a: Admission;
    try {
      // The client's timestamp takes no part in anything, including the conformance check.
      a = this.core.admit(ev, 0);
    } catch (e) {
      return deny(messageOf(e));
    }
    if (hasOwn(a, 'refused')) return this.refused(ev, this.closed ? deny('the engine is closed') : a.refused, own(a, 'gap'));
    const admitted = a;
    const gap = (cause: string): GapRequest | undefined => (admitted.decision ? undefined : { key: admitted.key, cause, at: undefined });
    // A closed engine records nothing, and a fact it is still handed is lost: it writes the gap if the pool lets it, and can keep none (`gapError`, without `pending`).
    if (this.closed) return this.refused(ev, deny('the engine is closed'), gap('the engine is closed'));
    try {
      const idempotencyKey = own(options, 'idempotencyKey');
      // Set when the gap the decision is under is the store-wide one.
      let wide = false;
      const work = () => this.store.record({
        key: admitted.key, event: admitted.event, bytes: admitted.bytes, owned: true, retention: this.core.retention,
        decide: admitted.decision ? (window, e, open) => {
          wide = open !== undefined && own(open, 'storeWide') === true;
          return this.core.decide(window, e, open);
        } : null,
        policy: this.policy, maxReplayAgeSeconds: this.maxReplayAgeSeconds, denyOnGap: this.core.gapMode === 'deny',
        ...(this.core.indexer ? { indexer: this.core.indexer } : {}),
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      });
      const r = await (this.queue ? this.queue.run(admitted.key, work, this.maxWaitMs) : work());
      if (!r.recorded) return await this.refused(ev, this.whilePending(admitted.key, admitted.reject(r.reason, own(r, 'nonconforming'))), gap(r.reason));
      const ts = own(r, 'ts'), decision = own(r, 'decision'), ahead = own(r, 'clockAheadSeconds');
      const outcome: PostgresOutcome = { recorded: true, ts, seq: own(r, 'seq'), ...(decision ? { decision } : {}), ...(own(r, 'replayed') ? { replayed: true } : {}) };
      if (wide && decision && this.core.gapMode === 'deny') outcome.storeWideGap = true;
      if (ahead !== undefined) {
        outcome.clockAheadSeconds = ahead;
        if (ahead > this.skewTolerance && this.onClockSkew && ts !== undefined) {
          try { this.onClockSkew({ key: admitted.key, aheadSeconds: ahead, ts }); } catch { /* ignored */ }
        }
      }
      return outcome;
    } catch (e) {
      const reason = messageOf(e);
      const outcome: PostgresOutcome = admitted.reject(reason);
      if (e instanceof CommitOutcomeUnknownError) outcome.commitUnknown = true;
      const denied = own(outcome, 'decision');
      if (e instanceof EngineLimitError && denied) denied.code = e.code;
      return this.refused(ev, this.whilePending(admitted.key, outcome), gap(reason));
    }
  }

  /**
   * A decision that was refused, or whose transaction failed, on a key with
   * a pending gap: the gap is still not in the database, and the deny says
   * that first. (A call whose transaction commits has written the pending
   * gap before deciding, and is denied by the gap it wrote.)
   */
  private whilePending(key: string, outcome: PostgresOutcome): PostgresOutcome {
    if (!own(outcome, 'decision') || this.core.gapMode !== 'deny') return outcome;
    const p = this.store.pendingGap(key);
    if (!p) return outcome;
    const lost = p.count === 1 ? 'a history event was refused' : `${p.count} history events were refused, the latest`;
    const wide = own(p, 'storeWide') === true;
    const what = wide
      ? `the history store has a store-wide gap that is pending, which covers this partition key: ${lost} (${p.cause}) when this engine had no room to keep another key pending`
      : `the history of this partition key has a gap that is pending: ${lost} (${p.cause})`;
    if (wide) outcome.storeWideGap = true;
    outcome.decision = {
      allowed: false, rules: [], code: 'history-gap',
      errors: [`${what}; the gap could not be recorded in the database yet (${p.error}), so this engine denies decisions on ${wide ? 'every key' : 'the key'} until it is, and this call could not record it either: ${own(outcome, 'reason') ?? 'refused'}`],
    };
    return outcome;
  }

  /** Finish a refusal: record the gap it leaves (under `onHistoryGap: 'deny'`), and tell `onRefused`. Never rejects. */
  private async refused(given: unknown, outcome: PostgresOutcome, gap?: GapRequest): Promise<PostgresOutcome> {
    if (gap && this.core.gapMode === 'deny') {
      try { outcome.gap = await this.store.openGap(gap.key, gap.cause, this.core.retention); } catch (e) {
        // Kept pending by the store (under the key, or store-wide when it had no room for another key), unless it is closed.
        outcome.gapError = e instanceof GapNotRecordedError && e.pending
          ? { key: e.key, cause: gap.cause, error: messageOf(e), pending: true }
          : { key: gap.key, cause: gap.cause, error: messageOf(e) };
      }
      const opened = own(outcome, 'gap');
      if ((opened && own(opened, 'storeWide') === true) || own(outcome, 'gapError')?.key === STORE_WIDE) {
        outcome.storeWideGap = true;
        outcome.lostKey = gap.key;
      }
    }
    notifyRefused(this.core.onRefused, given, outcome);
    return outcome;
  }

  /**
   * The open gaps in the store: every partition key whose history has a gap
   * that has not cleared (see `onHistoryGap`). Every engine on the store
   * sees the same ones. At most `limit` (default 1000).
   */
  gaps(options?: { limit?: number }): Promise<HistoryGap[]> {
    const limit = own(options, 'limit');
    return this.store.gaps(this.core.retention, limit === undefined ? {} : { limit });
  }

  /**
   * The open gap that bears on one partition key (`keyOf`): its own, or else
   * the store-wide gap (`storeWide`, key `'*'`), or null. Gaps in the
   * database only: see `pendingGaps()`.
   */
  async gap(key: string): Promise<HistoryGap | null> {
    const own = (await this.store.gaps(this.core.retention, { key }))[0];
    if (own || key === STORE_WIDE) return own ?? null;
    return (await this.store.gaps(this.core.retention, { key: STORE_WIDE }))[0] ?? null;
  }

  /**
   * The gaps this engine could not write to the database yet. It denies
   * decisions on those keys and keeps trying (the next call on the key, and a
   * background retry); no other engine knows of them. Empty when all is well.
   */
  pendingGaps(): PendingGap[] {
    return this.store.pendingGaps();
  }

  /**
   * Stop this engine: its background retry ends, it tries once more to
   * write every pending gap, and it resolves with the ones it still could
   * not write. Those are lost with the process unless the caller acts on
   * them (log them; acknowledge nothing on their keys). Afterwards every
   * call is refused. The pool is the caller's and stays open.
   */
  close(): Promise<PendingGap[]> {
    this.closed = true;
    return this.store.close();
  }

  /**
   * Clear the gap of one partition key (`keyOf`), in a transaction under the
   * key's lock: the operator's statement that the missing facts do not
   * matter, or have been dealt with. Resolves with the gap that was cleared,
   * or null when the key had none. Rejects if the database cannot be reached.
   * `STORE_WIDE` (`'*'`) names the store-wide gap. What this engine still has
   * pending for the key is cleared with it.
   *
   * With `seen`, a gap as `gaps()`, `gap(key)` or `pendingGaps()` gave it,
   * only that gap is cleared: if another event has been lost on the key
   * since, nothing is, the gap goes on denying and this resolves with null.
   * A gap of the database leaves what is pending alone, and the other way
   * round. Use it whenever somebody looked first: a plain call also clears
   * the losses they have not seen.
   */
  acknowledgeGap(key: string, seen?: HistoryGap | PendingGap): Promise<HistoryGap | null> {
    return this.store.acknowledgeGap(key, this.core.retention, seen);
  }

  /**
   * Clear every open gap in the store in one call: the operator's word,
   * about all of them at once, that the missing facts do not matter or have
   * been dealt with. With a `filter`, only the gaps it names
   * (`{ cause }`: those whose latest cause begins with that text; `{ seen }`:
   * those of a list, from `gaps()` and `pendingGaps()`, that no event has
   * been lost on since). The
   * store-wide gap is included, and so is what this engine still has
   * pending. Resolves with how many were cleared; rejects if the database
   * cannot be reached, or if a key that was busy could not be locked in time
   * (the rest are then cleared: call it again). Very many gaps take seconds
   * (docs/stores.md): give the pool a `statement_timeout` that allows it.
   * Everything `acknowledgeGap` warns of applies to every
   * gap this clears. Another engine's pending gaps are its own: it writes
   * them when it can, and they open again.
   */
  acknowledgeGaps(filter?: GapFilter): Promise<number> {
    return this.store.acknowledgeGaps(filter);
  }

  /**
   * Make every engine on this store, in every process, drop the windows it
   * has cached. For whoever changes the store's tables by hand or restores
   * them from a backup: call it in the same maintenance step. See
   * docs/incremental.md.
   */
  invalidateCaches(): Promise<void> {
    return this.store.invalidateCaches();
  }

  /**
   * Delete events that `max_horizon` has expired from keys that are not being
   * written to, and clear the gaps those keys' clocks have passed. Run it
   * periodically. Without a `max_horizon` it deletes nothing.
   */
  prune(options?: PruneOptions): Promise<PruneResult> {
    return this.store.prune(own(this.core.retention, 'maxHorizon'), options);
  }
}

/** The engine options the Postgres engine passes on. */
const ENGINE_KEYS = ['policies', 'schema', 'eventSchema', 'macros', 'onPolicyError', 'historyLimit', 'maxEventBytes', 'maxWindowBytes', 'stepBudget', 'providers',
  'maxPendingPerKey', 'maxPending', 'maxPendingBytes', 'onHistoryGap', 'onRefused', 'experimentalArithmetic', 'incremental'] as const satisfies readonly (keyof Options)[];
