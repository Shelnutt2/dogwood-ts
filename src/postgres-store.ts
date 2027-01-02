/**
 * The Postgres history store. docs/stores.md has the design and its reasoning;
 * the short version:
 *
 * - One `record` call is one READ COMMITTED transaction: take the key's
 *   lock, stamp the event from the database clock (the same statement reads
 *   what the store is bound to, so that is read with the lock held), drop
 *   what `max_horizon` has expired, load the key's window, decide, insert
 *   the event with its decision, commit. Anything that throws rolls the
 *   whole thing back.
 * - A key's events are bounded in number (`historyLimit`) and in size
 *   (`maxWindowBytes`), in the unit every store uses: the engine's estimate
 *   of the heap an event holds (`estimateBytes`), computed once at the
 *   boundary and stored with the row. The window a decision loads is cut off
 *   in SQL at that size, so a decision's memory is bounded before any of it
 *   is spent.
 * - A gap that could not be written (no connection, the key's lock not had
 *   in time) is kept pending in this process and written first by the next
 *   transaction this process gets on the key, and by a background retry.
 *   Until then this process denies the key; the others do not know.
 * - The key lock is `pg_advisory_xact_lock` on a 64-bit hash of the canonical
 *   partition key. History is looked up by the full key text, so a hash
 *   collision makes two keys wait for each other and nothing else.
 * - Every statement after the lock statement takes a fresh snapshot (that is
 *   what READ COMMITTED means), so it sees everything earlier holders of the
 *   lock committed. That is the whole correctness argument, and it is why the
 *   isolation level is set explicitly and never inherited.
 * - The window a decision reads may come from this process's cache
 *   (window-cache.ts) instead of from the table, but only when the key's
 *   generation, read under the lock, is the one the cached window was
 *   committed with. Every committed write to a key's events sets a new
 *   random generation, so a window anyone else has written to since is never
 *   used. Nothing else is cached: the key's counters, clock and gap are read
 *   from its row, under the lock, by every call.
 *
 * This module does not import `pg`. It talks to whatever pool the caller
 * supplies, through the structural types below. It does import `node:crypto`
 * (SHA-256 for lock ids and the fingerprint), which is why it and the entry
 * point that loads it are compiled with Node's types and the core is not.
 */
import { createHash } from 'node:crypto';
import { EVENT_FORMAT, decodeEvent, encodeEvent } from './codec.ts';
import type { Decision, EngineCore } from './engine.ts';
import { LIMIT_CODES, messageOf, type LimitCode } from './errors.ts';
import { testHooks } from './internal/test-hooks.ts';
import { DogwoodError } from './lexer.ts';
import { member, own, ownCopy } from './own.ts';
import { detach } from './snapshot.ts';
import { DEFAULT_MAX_EVENT_BYTES, DEFAULT_MAX_WINDOW_BYTES, MAX_GAP_CAUSE_LENGTH, STORE_WIDE, checkedKeyLength, estimateBytes, gapQuery, sameGap, seenGap, type AsyncDecideFn, type AsyncHistoryStore, type GapFilter, type HistoryGap, type HistoryWindow, type PruneResult, type RecordRequest, type RecordResult, type Retention } from './store.ts';
import type { Event } from './trace.ts';
import { CachedWindow, WindowCache, type WindowCacheOptions, type WindowCacheStats } from './window-cache.ts';

export type { PruneResult } from './store.ts';

// ---------------------------------------------------------------- the driver, structurally

/** What this store needs of a `pg` query result. */
export interface PgResult { rows: Record<string, unknown>[]; rowCount?: number | null; command?: string }
/** What this store needs of a checked-out `pg.PoolClient`. */
export interface PgClient {
  query(text: string, values?: unknown[]): Promise<PgResult>;
  /** Passing `true` (or an error) tells the pool to close the connection instead of reusing it. */
  release(destroy?: boolean | Error): void;
  /**
   * A `pg` client is an event emitter, and says that its connection died
   * with an `error` event. When these two are present the store listens for
   * as long as it holds the client, so that a connection lost between two
   * statements (while an information provider is awaited, say) is a failed
   * transaction and not an unhandled `error` event, which would end the process.
   */
  on?(event: 'error', listener: (error: Error) => void): unknown;
  removeListener?(event: 'error', listener: (error: Error) => void): unknown;
}
/** What this store needs of a `pg.Pool`. Any `pg.Pool` fits. */
export interface PgPool { connect(): Promise<PgClient> }

export interface PostgresStoreOptions {
  /** A pool connected to the primary. The store never opens connections of its own. */
  pool: PgPool;
  /**
   * What the stored history means: a canonical description of the event
   * schema and partition definition (`storeDefinition`). Its fingerprint is
   * recorded by `migrate()` and checked inside every transaction.
   */
  definition: string;
  /** Schema holding the tables. Must exist. Default `public`. Lower-case identifier. */
  schema?: string;
  /** Table name prefix. Default `dogwood_`. Lower-case identifier, at most 40 characters. */
  prefix?: string;
  /**
   * Milliseconds to wait for a key's lock before giving up (and denying).
   * Costs one extra round trip per call. Default: whatever `lock_timeout` the
   * connection already has, which for Postgres itself is "wait forever".
   */
  lockTimeoutMs?: number;
  /**
   * Milliseconds the write of a gap waits for its key's lock. A gap is what
   * remembers that a history event was lost, so it waits longer than a
   * decision does. Default: ten times `lockTimeoutMs`, or the connection's
   * own `lock_timeout` when that is not set.
   */
  gapLockTimeoutMs?: number;
  /**
   * Most partition keys whose gap this process keeps pending (a gap that
   * could not be written yet). Default 10000. A gap on one more key is not
   * dropped: it becomes the pending store-wide gap, which denies every key.
   * It takes that many distinct keys pending at once, never one event: a
   * key is at most `MAX_KEY_LENGTH` characters, so at the default the
   * pending keys are at most 40 MB of text.
   */
  maxPendingGaps?: number;
  /**
   * The per-process cache of decoded windows (docs/incremental.md). Default:
   * on, holding at most 200000 events and 128 MiB of events (by their size,
   * `estimateBytes`) over at most 5000 keys, least recently used dropped
   * first; the key used last always stays, so no key is too large to cache.
   * `false` reads the key's window from the database for every decision.
   */
  cache?: false | WindowCacheOptions;
}

/** Default for `maxPendingGaps`. */
export const DEFAULT_MAX_PENDING_GAPS = 10_000;
/** First and longest wait between two background attempts to write the pending gaps, in milliseconds. */
const RETRY_FIRST_MS = 200, RETRY_MOST_MS = 30_000;

/** A gap this process could not write to the database yet. It is denying the key in this process only. */
export interface PendingGap {
  /** The partition key, or `STORE_WIDE` (`'*'`) for the pending store-wide gap. */
  key: string;
  /** Why the latest of its history events was refused. */
  cause: string;
  /** Refused history events not yet known to be recorded in a gap. */
  count: number;
  /** Why the latest attempt to write it failed. */
  error: string;
  /** Present on the pending store-wide gap. */
  storeWide?: true;
}

/**
 * `openGap` could not write the gap. Unless `pending` is false (the store is
 * closed), it is kept pending under `key` (the partition key, or
 * `STORE_WIDE` when there was no room for another key): this process denies
 * on its account and keeps trying to write it.
 */
export class GapNotRecordedError extends DogwoodError {
  readonly key: string;
  readonly pending: boolean;
  constructor(message: string, key: string, pending: boolean) {
    super(message);
    this.key = key;
    this.pending = pending;
  }
}

export interface MigrateOptions {
  /**
   * Re-bind an existing store to this engine's definition even though it was
   * written under a different one. Only for an operator who has checked that
   * the stored history still means the same thing.
   */
  allowDefinitionChange?: boolean;
}
export interface PruneOptions {
  /** Keys examined per batch. Default 500. */
  batch?: number;
  /**
   * Also delete the bookkeeping row of a key that has no events left. The
   * row is what remembers the key's last timestamp; see docs/stores.md
   * before turning this on. Default false.
   */
  dropEmptyKeys?: boolean;
}
/** Default for `maxReplayAgeSeconds`: how old a stored allow an idempotency-key replay may still return. */
export const DEFAULT_MAX_REPLAY_AGE_SECONDS = 300;

/** What `PostgresStore.record` takes: a record request and, optionally, the caller's idempotency key for it. */
export interface PostgresRecordRequest extends RecordRequest<AsyncDecideFn> {
  /**
   * Names this event for retries: printable ASCII, 1 to 128 characters,
   * unique per logical event within its partition key. If the key's history
   * already holds an event recorded under it, nothing is recorded or decided
   * again: the stored timestamp and sequence are returned, with `replayed`.
   * If that stored event is not this one, the call is refused.
   *
   * The stored decision is returned too, with one exception. A stored allow
   * is returned only if it was made under the same `policy`, no more than
   * `maxReplayAgeSeconds` ago, and (with `denyOnGap`) the key has no open
   * gap. Otherwise the replay's decision is a deny with the code
   * `stale-replay`. Nothing is decided again.
   */
  idempotencyKey?: string;
  /**
   * Identifies what the caller decides with (the engine passes a hash of its
   * policies, schemas and the options that change verdicts). Stored with
   * every decision and compared on replay.
   */
  policy?: string;
  /** Seconds on the database clock. Default `DEFAULT_MAX_REPLAY_AGE_SECONDS`. */
  maxReplayAgeSeconds?: number;
  /** Do not replay a stored allow while the key has an open gap. */
  denyOnGap?: boolean;
}
export type PostgresRecordResult = RecordResult & {
  /** Nothing was written: this is what an earlier call with the same idempotency key recorded. */
  replayed?: true;
  /**
   * The key's clock is this many seconds ahead of the database clock: the
   * database clock was ahead when an earlier event was stamped and has since
   * come back. The event was stamped with the key's clock (a key's time never
   * runs backwards), so the key's time stands still until the database clock
   * catches up. Present whenever it is more than zero.
   */
  clockAheadSeconds?: number;
};

/** One stored row, as `PostgresStore.read` returns it. */
export interface StoredEvent {
  seq: number;
  event: Event;
  /** Null for history-only kinds. */
  decision: Decision | null;
}

/**
 * COMMIT was sent and did not come back with a confirmation. The event may or
 * may not be in history. The request must be treated as denied.
 */
export class CommitOutcomeUnknownError extends DogwoodError {}

/** The schema version this code reads and writes. */
export const SCHEMA_VERSION = 1;
/** Oldest server `migrate()` accepts (PostgreSQL 14.0). */
export const MIN_SERVER_VERSION = 140000;

// ---------------------------------------------------------------- helpers

/** SHA-256 of a string's UTF-8 bytes, in hex. */
const sha256Hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
/** The first 64 bits of SHA-256 of a string's UTF-8 bytes, as a signed integer: what a Postgres `bigint` holds. */
const sha256Int64 = (s: string): bigint => createHash('sha256').update(s, 'utf8').digest().readBigInt64BE(0);

const IDENT = /^[a-z_][a-z0-9_]*$/;
/** A strictly validated, quoted SQL identifier. Values never go through here; they are always parameters. */
export function identifier(name: unknown, what: string, maxLength: number): string {
  if (typeof name !== 'string' || !IDENT.test(name) || name.length > maxLength) {
    throw new DogwoodError(`${what} must match ${IDENT.source} and be at most ${maxLength} characters: ${JSON.stringify(name)}`);
  }
  return `"${name}"`;
}

const INT = /^-?(0|[1-9][0-9]*)$/;
/** A bigint column selected as text, as an exact JavaScript integer. */
function int(v: unknown, what: string): number {
  const n = typeof v === 'string' && INT.test(v) ? Number(v) : NaN;
  if (!Number.isSafeInteger(n)) throw new DogwoodError(`${what} from the database is not a safe integer: ${JSON.stringify(v)}`);
  return n;
}
function text(v: unknown, what: string): string {
  if (typeof v !== 'string') throw new DogwoodError(`${what} from the database is not text`);
  return v;
}
function affected(r: PgResult, what: string): number {
  const rowCount = own(r, 'rowCount');
  if (typeof rowCount !== 'number' || !Number.isSafeInteger(rowCount) || rowCount < 0) throw new DogwoodError(`${what}: the driver reported no row count`);
  return rowCount;
}
function one(r: PgResult, what: string): Record<string, unknown> {
  if (r.rows.length !== 1) throw new DogwoodError(`${what}: expected one row, got ${r.rows.length}`);
  return r.rows[0]!;
}
/** A nullable bigint column selected as text. */
const intOrNull = (v: unknown, what: string): number | null => (v === null || v === undefined ? null : int(v, what));

function decisionIn(v: unknown): Decision | null {
  if (v === null || v === undefined) return null;
  const j = JSON.parse(text(v, 'decision')) as Decision;
  // Own properties only: a stored decision that lacks a member is not valid, whatever a prototype holds.
  const isObject = typeof j === 'object' && j !== null;
  const allowed = isObject ? own(j, 'allowed') : undefined, rules = isObject ? own(j, 'rules') : undefined;
  const errors = isObject ? own(j, 'errors') : undefined, code = isObject ? own(j, 'code') : undefined;
  const ok = isObject && typeof allowed === 'boolean'
    && Array.isArray(rules) && rules.every((n) => Number.isSafeInteger(n))
    && Array.isArray(errors) && errors.every((s) => typeof s === 'string')
    && (!Object.hasOwn(j, 'code') || LIMIT_CODES.includes(code as LimitCode));
  if (!ok) throw new DogwoodError('stored decision is not valid');
  return Object.hasOwn(j, 'code') ? { allowed, rules, errors, code } : { allowed, rules, errors };
}
function decisionOut(d: Decision): string {
  const code = own(d, 'code');
  return JSON.stringify(code === undefined ? { allowed: d.allowed, rules: d.rules, errors: d.errors } : { allowed: d.allowed, rules: d.rules, errors: d.errors, code });
}

/** A gap's cause as it is stored: bounded, and nothing Postgres `text` refuses. */
function causeOut(cause: unknown): string {
  const given = typeof cause === 'string' ? cause : messageOf(cause);
  // Cut first: what is cleaned is then bounded, whatever was handed in. The same length as the in-memory store's.
  const s = (given.length > MAX_GAP_CAUSE_LENGTH ? `${given.slice(0, MAX_GAP_CAUSE_LENGTH)}...` : given).replace(/[\u0000-\u001f\u007f\ud800-\udfff]/g, ' ');
  return detach(s);
}
/** Why a pending gap could not be written, as it is kept with the gap: bounded, in storage of its own. */
const errorKept = (e: string): string => detach(e.length > MAX_ERROR_KEPT ? `${e.slice(0, MAX_ERROR_KEPT)}...` : e);
const MAX_ERROR_KEPT = 1000;
/** When a gap at `at` clears by itself: the first key time that is more than `maxHorizon` past it. */
function gapView(key: string, at: number, count: number, cause: string, maxHorizon: number | undefined): HistoryGap {
  const clearsAt = maxHorizon ? at + maxHorizon + 1 : undefined;
  const gap: HistoryGap = clearsAt !== undefined && Number.isSafeInteger(clearsAt) ? { key, cause, at, clearsAt, count } : { key, cause, at, count };
  if (key === STORE_WIDE) gap.storeWide = true;
  return gap;
}
/** The store-wide gap as the statements select it: its time, its count and its cause in one text column. */
const WIDE = /^(-?[0-9]+) ([0-9]+) ([^]*)$/;
function wideView(v: unknown, maxHorizon: number | undefined): HistoryGap | undefined {
  if (v === null || v === undefined) return undefined;
  const m = WIDE.exec(text(v, 'store-wide gap'));
  if (!m) throw new DogwoodError('the store-wide gap from the database is not valid');
  return gapView(STORE_WIDE, int(m[1], 'gap time'), int(m[2], 'gap count'), m[3]!, maxHorizon);
}
/** Whether a gap still bears on a decision stamped `ts`: not once the key's clock is more than the horizon past it. */
const open = (gap: HistoryGap | undefined, ts: number): gap is HistoryGap => {
  if (gap === undefined) return false;
  const clearsAt = own(gap, 'clearsAt');
  return !(clearsAt !== undefined && ts >= clearsAt);
};

/** SHA-256 of a string, in hex: how the Postgres engine names what it decides with. */
export function fingerprintOf(s: string): string {
  return sha256Hex(s);
}

/** Whole seconds on the database clock, read when the statement runs (not at transaction start). */
const DB_CLOCK = 'floor(extract(epoch FROM clock_timestamp()))::bigint';

// ---------------------------------------------------------------- what a store means

/**
 * The canonical description of what a stored history means: the event
 * schema (kinds, fields, pins, `max_horizon`), the partition definition, and
 * the versions of the key and event encodings. `max_window` is left out: it
 * limits which policies load, not what is stored. Policies and the Cedar
 * schema are left out too: changing them is what a deploy is.
 */
export function storeDefinition(core: Pick<EngineCore, 'events' | 'partition'>): string {
  const plain = (x: unknown): unknown => {
    if (x instanceof Map) return { map: [...x].map(([k, v]) => [k, plain(v)]).sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)) };
    if (Array.isArray(x)) return x.map(plain);
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, plain(v)]));
    return x;
  };
  return JSON.stringify({
    dogwood: 'history',
    eventFormat: EVENT_FORMAT,
    keyFormat: 1,
    // The tables as this code makes them, within schema version 1: since 2, an event's row carries its size.
    // A store made by an earlier development build has another fingerprint, and is refused on first use.
    layout: 2,
    maxHorizon: core.events.maxHorizon ?? null,
    partition: plain(core.partition),
    kinds: plain(core.events.kinds),
  });
}

// ---------------------------------------------------------------- the store

/**
 * The Postgres store. `PostgresEngine` is the front door; use the store
 * directly only for audit reads and operations. Called directly, it trusts
 * its caller: `record` enforces the retention it is handed, and `prune` the
 * horizon it is handed.
 */
export class PostgresStore implements AsyncHistoryStore {
  private pool: PgPool;
  private lockTimeout: string | undefined;
  /** `schema.prefix`: names this store among others in the same database. */
  readonly id: string;
  readonly definition: string;
  /** SHA-256 of `definition`. */
  readonly fingerprint: string;
  private t: { meta: string; keys: string; events: string; keysHashIdx: string; keysGapIdx: string; eventsIdemIdx: string };
  /** What the store is bound to, as two columns of whatever statement reads it. */
  private bound: string;
  /** The store-wide gap, as a column of whatever statement reads it; `$n` is the lookup hash of `STORE_WIDE`. */
  private wide: (n: number) => string;
  private cache: WindowCache | undefined;
  private gapLockTimeout: string | undefined;
  /**
   * Gaps not yet known to be in the database, by key (`STORE_WIDE` for the
   * store-wide one). `total` counts the refused events ever put here and
   * `written` the ones a confirmed commit wrote: a loss is never taken out
   * on the strength of anything else.
   */
  private pending = new Map<string, Pending>();
  private maxPendingGaps: number;
  private retry: { timer: ReturnType<typeof setTimeout> | undefined; delay: number; running: Promise<void> | undefined } = { timer: undefined, delay: RETRY_FIRST_MS, running: undefined };
  private closed = false;
  /** Calls of `acknowledgeGaps` in progress. While there is one, the background retry begins no new write. */
  private clearing = 0;

  constructor(options: PostgresStoreOptions) {
    // Own properties only, read once: nothing inherited can pass for an option.
    const o = ownCopy(options, ['pool', 'definition', 'schema', 'prefix', 'lockTimeoutMs', 'gapLockTimeoutMs', 'maxPendingGaps', 'cache']);
    if (typeof o.pool?.connect !== 'function') throw new DogwoodError('a pg Pool is required');
    if (typeof o.definition !== 'string' || !o.definition) throw new DogwoodError('a store definition is required');
    const schemaName = o.schema === undefined ? 'public' : o.schema;
    const prefix = o.prefix === undefined ? 'dogwood_' : o.prefix;
    const schema = identifier(schemaName, 'schema', 63);
    identifier(prefix, 'table prefix', 40);
    const table = (suffix: string) => `${schema}.${identifier(prefix + suffix, 'table name', 63)}`;
    const index = (suffix: string) => identifier(`${prefix}${suffix}`, 'index name', 63);
    this.t = { meta: table('meta'), keys: table('keys'), events: table('events'), keysHashIdx: index('keys_hash_idx'), keysGapIdx: index('keys_gap_idx'), eventsIdemIdx: index('events_idem_idx') };
    this.bound = `(SELECT fingerprint FROM ${this.t.meta}) AS fingerprint, (SELECT schema_version::text FROM ${this.t.meta}) AS schema_version`;
    if (o.lockTimeoutMs !== undefined) {
      if (!Number.isSafeInteger(o.lockTimeoutMs) || o.lockTimeoutMs <= 0) throw new DogwoodError('lockTimeoutMs must be a positive integer');
      this.lockTimeout = `${o.lockTimeoutMs}ms`;
      // A gap waits longer for its key than a decision does: losing it is worse than waiting.
      this.gapLockTimeout = `${Math.min(o.lockTimeoutMs * 10, 2 ** 31 - 1)}ms`;
    }
    if (o.gapLockTimeoutMs !== undefined) {
      if (!Number.isSafeInteger(o.gapLockTimeoutMs) || o.gapLockTimeoutMs <= 0 || o.gapLockTimeoutMs > 2 ** 31 - 1) throw new DogwoodError('gapLockTimeoutMs must be a positive integer');
      this.gapLockTimeout = `${o.gapLockTimeoutMs}ms`;
    }
    if (o.maxPendingGaps !== undefined && (!Number.isSafeInteger(o.maxPendingGaps) || o.maxPendingGaps < 0)) throw new DogwoodError('maxPendingGaps must be a non-negative integer');
    this.maxPendingGaps = o.maxPendingGaps ?? DEFAULT_MAX_PENDING_GAPS;
    const keysTable = this.t.keys;
    this.wide = (n) => `(SELECT w.gap_at::text || ' ' || w.gap_count::text || ' ' || COALESCE(w.gap_cause, '') FROM ${keysTable} w
      WHERE w.key_hash = $${n}::bigint AND w.key = '${STORE_WIDE}' AND w.gap_at IS NOT NULL) AS wide`;
    if (o.cache !== false) {
      try { this.cache = new WindowCache(o.cache); } catch (e) { throw new DogwoodError(messageOf(e)); }
    }
    this.pool = o.pool;
    this.id = `${schemaName}.${prefix}`;
    this.definition = o.definition;
    this.fingerprint = sha256Hex(o.definition);
  }

  /**
   * The advisory lock id for a key: 64 bits of SHA-256 over the store's name
   * and the key, so that two stores in one database do not wait on each other.
   */
  private lockId(key: string): string {
    const custom = testHooks(this).hash;
    return (custom ? BigInt.asIntN(64, custom(key)) : sha256Int64(`dogwood-ts:lock:${this.id}\n${key}`)).toString();
  }
  /**
   * The indexed lookup hash of a key: 64 bits of SHA-256 over the key alone
   * (so renaming the schema does not orphan rows). Only ever used together
   * with a comparison of the full key text.
   */
  private keyHash(key: string): string {
    const custom = testHooks(this).hash;
    return (custom ? BigInt.asIntN(64, custom(key)) : sha256Int64(`dogwood-ts:key\n${key}`)).toString();
  }
  /**
   * The clock as SQL, and the parameter it needs. Always the database's own
   * clock, read when the statement runs. (The repository's tests can put a
   * client value there through `internal/test-hooks.ts`. The published
   * build has an inert stub in that module's place: no hook can be set.)
   */
  private clock(parameter: number): { sql: string; values: string[] } {
    const now = testHooks(this).now;
    return now ? { sql: `$${parameter}::bigint`, values: [String(checkedSeconds(now()))] } : { sql: DB_CLOCK, values: [] };
  }
  /**
   * Check a client out, and give it back when `use` is done: closed instead
   * of reused if `use` says so or the connection reported an error meanwhile.
   */
  private async withClient<T>(use: (client: PgClient, state: { destroy: boolean }) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    const state = { destroy: false };
    // Nothing to do with the error here: the next statement on a dead connection fails, and that is handled.
    const onError = (): void => { state.destroy = true; };
    member(client, 'on')?.call(client, 'error', onError);
    try { return await use(client, state); } finally {
      // Giving the connection back is housekeeping. If it throws, what `use` did is still what happened: a
      // commit that was confirmed stays confirmed, and an error from `use` is not replaced by this one.
      try { member(client, 'removeListener')?.call(client, 'error', onError); } catch { /* the pool's business */ }
      try { client.release(state.destroy); } catch { /* the pool's business */ }
    }
  }
  private query(sql: string, values: unknown[]): Promise<PgResult> {
    return this.withClient(async (client, state) => {
      try { return await client.query(sql, values); } catch (e) { state.destroy = true; throw e; }
    });
  }

  /**
   * Run `body` in one READ COMMITTED transaction on one connection.
   * Resolves only after COMMIT is confirmed. If anything throws before
   * COMMIT is sent, the transaction is rolled back and the error rethrown.
   * If COMMIT itself fails, the outcome is unknown and says so.
   */
  private transaction<T>(body: (client: PgClient) => Promise<T>): Promise<T> {
    return this.withClient(async (client, state) => {
      let committing = false;
      try {
        // Explicit, because correctness depends on it: under REPEATABLE READ or
        // SERIALIZABLE the snapshot would predate the lock and the window would be stale.
        await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        const result = await body(client);
        await testHooks(this).at?.('committing', client);
        committing = true;
        const done = await client.query('COMMIT');
        // COMMIT of a transaction the server had already aborted "succeeds" with the tag ROLLBACK.
        const tag = own(done, 'command');
        if (tag !== undefined && tag !== 'COMMIT') throw new DogwoodError(`COMMIT answered ${tag}`);
        return result;
      } catch (e) {
        if (committing) {
          state.destroy = true;
          throw new CommitOutcomeUnknownError(`commit outcome unknown: ${messageOf(e)}`);
        }
        try { await client.query('ROLLBACK'); } catch { state.destroy = true; }
        throw e;
      }
    });
  }

  /**
   * Take the key's lock. Nothing else is read by this statement: a statement
   * sees the database as it was when the statement started, which is before
   * it waited for the lock. Whatever must be read under the lock (what the
   * store is bound to, the key's row) is read by the statements after it,
   * each through `this.bound` and `checkBinding`.
   */
  private async lock(client: PgClient, lockId: string, timeout: string | undefined = this.lockTimeout): Promise<void> {
    if (testHooks(this).skipKeyLock) return;
    if (timeout !== undefined) await client.query(`SELECT set_config('lock_timeout', $1::text, true)`, [timeout]);
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockId]);
  }
  private checkBinding(row: Record<string, unknown>): void {
    if (row['schema_version'] === null || row['schema_version'] === undefined) throw new DogwoodError(`history store ${this.id} is not initialised; run migrate()`);
    const version = int(row['schema_version'], 'schema version');
    if (version !== SCHEMA_VERSION) throw new DogwoodError(`history store ${this.id} has schema version ${version}, this code needs ${SCHEMA_VERSION}; run migrate()`);
    if (row['fingerprint'] !== this.fingerprint) {
      throw new DogwoodError(`history store ${this.id} was written under a different event schema or partition definition, or by an earlier build of dogwood-ts; refusing to use it`);
    }
  }

  /**
   * Create or upgrade the tables and bind the store to this definition.
   * Idempotent, and safe to run from several processes at once. Refuses a
   * store written under a different definition unless told otherwise.
   */
  async migrate(options: MigrateOptions = {}): Promise<void> {
    const { meta, keys, events, keysHashIdx, keysGapIdx, eventsIdemIdx } = this.t;
    const allowDefinitionChange = own(options, 'allowDefinitionChange') === true;
    await this.transaction(async (client) => {
      const server = int(one(await client.query(`SELECT current_setting('server_version_num') AS v`), 'server version')['v'], 'server version');
      if (server < MIN_SERVER_VERSION) throw new DogwoodError(`PostgreSQL 14 or later is required (server_version_num is ${server})`);
      // Serialize migrators: CREATE TABLE IF NOT EXISTS is not safe against itself.
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [sha256Int64(`dogwood-ts:migrate:${this.id}`).toString()]);
      await client.query(`CREATE TABLE IF NOT EXISTS ${meta} (
        singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
        schema_version integer NOT NULL,
        fingerprint text NOT NULL,
        definition text NOT NULL,
        epoch uuid NOT NULL DEFAULT gen_random_uuid(),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
      const existing = (await client.query(`SELECT schema_version::text AS schema_version, fingerprint FROM ${meta}`)).rows;
      if (existing.length > 1) throw new DogwoodError(`history store ${this.id} has more than one meta row`);
      let version = existing.length ? int(existing[0]!['schema_version'], 'schema version') : 0;
      if (version > SCHEMA_VERSION) throw new DogwoodError(`history store ${this.id} has schema version ${version}, newer than this code (${SCHEMA_VERSION})`);
      if (version >= 1) {
        // Schema version 1 changed while nothing was released: an event's row now carries its size. There is no
        // upgrade for a store made before that, whatever the caller allows: its sizes were never computed.
        const sized = one(await client.query(
          `SELECT count(*)::text AS n FROM pg_attribute WHERE attrelid = to_regclass($1::text) AND attname = 'size' AND NOT attisdropped`, [events],
        ), 'table layout');
        if (int(sized['n'], 'column count') !== 1) {
          throw new DogwoodError(`history store ${this.id} was made by an earlier development build of dogwood-ts (its events have no size); it cannot be upgraded: use another schema or prefix, or drop its tables`);
        }
      }
      if (existing.length && existing[0]!['fingerprint'] !== this.fingerprint) {
        if (!allowDefinitionChange) {
          throw new DogwoodError(`history store ${this.id} was written under a different event schema or partition definition; use another schema or prefix, or pass allowDefinitionChange after checking the stored history still means the same`);
        }
        // History that now means something else is not what any cached window was decoded from: a new epoch.
        await client.query(`UPDATE ${meta} SET fingerprint = $1::text, definition = $2::text, epoch = gen_random_uuid(), updated_at = now()`, [this.fingerprint, this.definition]);
      }
      const steps: (() => Promise<void>)[] = [
        async () => {
          // One row per partition key ever seen: its identity, its clock, its counters, its gap, and the
          // generation of its events (set anew by every committed write to them; what a cached window is checked against).
          await client.query(`CREATE TABLE ${keys} (
            key_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            key_hash bigint NOT NULL,
            key text COLLATE "C" NOT NULL,
            last_ts bigint NOT NULL,
            last_seq bigint NOT NULL,
            live bigint NOT NULL CHECK (live >= 0),
            bytes bigint NOT NULL DEFAULT 0 CHECK (bytes >= 0),
            gap_at bigint,
            gap_count bigint NOT NULL DEFAULT 0,
            gap_cause text,
            gen uuid NOT NULL DEFAULT gen_random_uuid()
          )`);
          // Not unique on purpose: two keys may share a hash. They are told apart by the key text.
          await client.query(`CREATE INDEX ${keysHashIdx} ON ${keys} (key_hash)`);
          // The keys with an open gap, for `gaps()` and `prune`.
          await client.query(`CREATE INDEX ${keysGapIdx} ON ${keys} (key_id) WHERE gap_at IS NOT NULL`);
          await client.query(`CREATE TABLE ${events} (
            key_id bigint NOT NULL REFERENCES ${keys} (key_id),
            seq bigint NOT NULL,
            ts bigint NOT NULL,
            event text NOT NULL,
            size bigint NOT NULL CHECK (size >= 0),
            decision text,
            idem text COLLATE "C",
            policy text COLLATE "C",
            PRIMARY KEY (key_id, seq)
          )`);
          // An idempotency key names at most one event of a partition key.
          await client.query(`CREATE UNIQUE INDEX ${eventsIdemIdx} ON ${events} (key_id, idem) WHERE idem IS NOT NULL`);
        },
      ];
      for (; version < SCHEMA_VERSION; version++) await steps[version]!();
      if (existing.length) await client.query(`UPDATE ${meta} SET schema_version = $1::integer, updated_at = now() WHERE schema_version <> $1::integer`, [SCHEMA_VERSION]);
      else await client.query(`INSERT INTO ${meta} (schema_version, fingerprint, definition) VALUES ($1::integer, $2::text, $3::text)`, [SCHEMA_VERSION, this.fingerprint, this.definition]);
    });
  }

  /**
   * Record one event and, for a decision kind, decide it: one transaction.
   * Resolves with a verdict only after COMMIT is confirmed. Rejects on any
   * failure; the event is then not recorded, except after a
   * `CommitOutcomeUnknownError`, when nobody knows.
   */
  async record(request: PostgresRecordRequest): Promise<PostgresRecordResult> {
    const hooks = testHooks(this);
    const { retention } = request;
    const key = checkedKey(request.key);
    // Optional fields are read as own properties, once: a request or a retention object that lacks one lacks it.
    const idempotencyKey = own(request, 'idempotencyKey'), given = own(request, 'policy'), denyOnGap = own(request, 'denyOnGap') === true;
    const maxHorizon = own(retention, 'maxHorizon');
    const idem = idempotencyKey === undefined ? null : checkedIdempotencyKey(idempotencyKey);
    const policy = given === undefined ? null : checkedPolicy(given);
    const maxReplayAge = own(request, 'maxReplayAgeSeconds') ?? DEFAULT_MAX_REPLAY_AGE_SECONDS;
    if (typeof maxReplayAge !== 'number' || !Number.isFinite(maxReplayAge) || !(maxReplayAge > 0)) throw new DogwoodError('maxReplayAgeSeconds must be a positive, finite number of seconds');
    const maxEventBytes = own(retention, 'maxEventBytes') ?? DEFAULT_MAX_EVENT_BYTES;
    const maxWindowBytes = own(retention, 'maxWindowBytes') ?? DEFAULT_MAX_WINDOW_BYTES;
    if (this.closed) throw new DogwoodError(`history store ${this.id} is closed`);
    if (key === STORE_WIDE) throw new DogwoodError(`'${STORE_WIDE}' is not a partition key: it names the store-wide gap`);
    // The event's size, in the unit every store counts in: the heap it holds, as the engine estimated it at the
    // boundary (`estimateBytes`). It is what both limits compare, here as in the in-memory store, and it is stored
    // with the row, so that the two stores refuse the same events.
    const counted = own(request, 'bytes');
    const size = counted === undefined ? estimateBytes(request.event) : counted;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw new DogwoodError('the size of an event must be a non-negative integer');
    if (!(size <= maxEventBytes)) return { recorded: false, reason: `the event is larger than maxEventBytes (about ${size} bytes; the limit is ${maxEventBytes})` };
    // Encode before anything is opened: an event that cannot be stored exactly never opens a transaction.
    const encoded = encodeEvent(request.event);
    const lockId = this.lockId(key), keyHash = this.keyHash(key), wideHash = this.keyHash(STORE_WIDE);
    const { keys, events } = this.t;

    const refuse = (reason: string): never => { throw new Refusal(reason); };
    // With the key lock off (a test's negative control) nothing is serialized, so nothing may be cached.
    const cache = hooks.skipKeyLock ? undefined : this.cache;
    const indexer = own(request, 'indexer');
    // The window this call worked on, to go (back) into the cache once its transaction is known to have committed.
    let kept: CachedWindow | undefined;
    // The pending gaps this call wrote, to be taken off the pending list once its transaction is known to have committed.
    let wrote: readonly Wrote[] = NOTHING;
    const work = this.transaction(async (client): Promise<PostgresRecordResult> => {
      kept = undefined;
      wrote = NOTHING;
      await this.lock(client, lockId);
      await hooks.at?.('locked', client);
      // A gap this process could not write earlier (this key's, or the store-wide one) is written first, in
      // this transaction and under the key's lock: whatever is decided below is decided with it in the
      // key's row, and it is committed with the decision or not at all.
      if (this.pending.size > 0) wrote = await this.writePending(client, key);

      // A retry: whatever the first call committed is the answer. Nothing is stamped, written or decided.
      if (idem !== null) {
        const clock = this.clock(5);
        const seen = one(await client.query(
          `SELECT ${this.bound}, ${clock.sql}::text AS clock, k.last_ts::text AS last_ts, k.gap_at::text AS gap_at, ${this.wide(4)},
                  e.seq::text AS seq, e.ts::text AS ts, e.event, e.decision, e.policy
             FROM (SELECT 1) AS one
             LEFT JOIN ${keys} k ON k.key_hash = $1::bigint AND k.key = $2::text
             LEFT JOIN ${events} e ON e.key_id = k.key_id AND e.idem = $3::text`,
          [keyHash, key, idem, wideHash, ...clock.values],
        ), 'idempotency key');
        this.checkBinding(seen);
        if (seen['seq'] !== null && seen['seq'] !== undefined) {
          if (text(seen['event'], 'event') !== encoded) refuse('the idempotency key was already used for a different event on this partition key');
          const stored = decisionIn(seen['decision']);
          if ((stored === null) !== (request.decide === null)) refuse('the event recorded under this idempotency key was stored as another kind');
          const was = { ts: int(seen['ts'], 'timestamp'), seq: int(seen['seq'], 'sequence') };
          if (!stored) return { recorded: true, replayed: true, ...was };
          // A stored deny is always safe to repeat. A stored allow is repeated only while it is still what this engine would stand behind.
          if (!stored.allowed) return { recorded: true, replayed: true, decision: stored, ...was };
          const stale = (why: string): PostgresRecordResult => ({
            recorded: true, replayed: true, ...was,
            decision: { allowed: false, rules: [], errors: [`the event was recorded and allowed at ${was.ts} under this idempotency key, but ${why}; the stored allow is not repeated and nothing is decided again`], code: 'stale-replay' },
          });
          const now = int(seen['clock'], 'clock'), age = now - was.ts;
          if ((seen['policy'] ?? null) !== policy) return stale('it was decided under different policies, schemas or engine options');
          if (age < 0) return stale('it is stamped ahead of the database clock, so its age cannot be bounded');
          if (age > maxReplayAge) return stale(`that was ${age} seconds ago, more than maxReplayAgeSeconds (${maxReplayAge})`);
          if (denyOnGap) {
            const gapAt = intOrNull(seen['gap_at'], 'gap time');
            const keyNow = Math.max(int(seen['last_ts'], 'timestamp'), now);
            if (open(gapAt === null ? undefined : gapView(key, gapAt, 1, '', maxHorizon), keyNow)) return stale('the history of this partition key has had a gap since');
            if (open(wideView(seen['wide'], maxHorizon), keyNow)) return stale('the history store has had a store-wide gap since');
          }
          return { recorded: true, replayed: true, decision: stored, ...was };
        }
      }

      // Stamp: the key's clock never runs backwards, and seq orders equal stamps. The same statement reads,
      // with the lock held, what the store is bound to and everything the key's row says (counters, clock,
      // gap): none of that is ever taken from the cache. It also gives the key's events a new generation
      // and returns the one they had, which is what a cached window is checked against, with the store's
      // epoch as of now. (The generation they had is read by a subquery: a statement does not see the row
      // versions it writes itself, so the subquery finds the row as the statement found it.)
      const clock = this.clock(5);
      const returning = (prev: string) => `RETURNING key_id::text AS key_id, last_ts::text AS last_ts, last_seq::text AS last_seq, live::text AS live, bytes::text AS bytes,
        gap_at::text AS gap_at, gap_count::text AS gap_count, gap_cause, ${clock.sql}::text AS clock, ${this.bound}, ${this.wide(4)},
        gen::text AS gen, ${prev} AS prev_gen, (SELECT epoch::text FROM ${this.t.meta}) AS epoch`;
      let stamped = await client.query(
        `UPDATE ${keys} k SET last_ts = GREATEST(last_ts, ${clock.sql}), last_seq = last_seq + 1, live = live + 1, bytes = bytes + $3::bigint, gen = gen_random_uuid()
          WHERE key_hash = $1::bigint AND key = $2::text ${returning(`(SELECT o.gen::text FROM ${keys} o WHERE o.key_id = k.key_id)`)}`,
        [keyHash, key, String(size), wideHash, ...clock.values],
      );
      if (stamped.rows.length === 0) {
        stamped = await client.query(
          `INSERT INTO ${keys} (key_hash, key, last_ts, last_seq, live, bytes) VALUES ($1::bigint, $2::text, ${clock.sql}, 1, 1, $3::bigint) ${returning('NULL::text')}`,
          [keyHash, key, String(size), wideHash, ...clock.values],
        );
      }
      const row = one(stamped, 'stamp');
      this.checkBinding(row);
      const keyId = text(row['key_id'], 'key id');
      const ts = int(row['last_ts'], 'timestamp'), seq = int(row['last_seq'], 'sequence');
      let held = int(row['live'], 'event count') - 1;
      let heldBytes = int(row['bytes'], 'byte count') - size;
      const ahead = ts - int(row['clock'], 'clock');
      await hooks.at?.('stamped', client);

      // Retention: nothing older than the horizon survives this write, or is visible to it.
      const cutoff = maxHorizon ? ts - maxHorizon : undefined;
      let dropped = { events: 0, bytes: 0 };
      if (cutoff !== undefined) {
        // The stamp has already given the key a new generation in this transaction.
        dropped = await this.expire(client, keyId, cutoff, seq, false);
        held -= dropped.events;
        heldBytes -= dropped.bytes;
      }
      // The key's gap: gone once the key's clock is more than the horizon past it, which is when the lost event would have expired.
      let gap: HistoryGap | undefined;
      const gapAt = intOrNull(row['gap_at'], 'gap time');
      if (gapAt !== null) {
        gap = gapView(key, gapAt, int(row['gap_count'], 'gap count'), typeof row['gap_cause'] === 'string' ? row['gap_cause'] : '', maxHorizon);
        if (!open(gap, ts)) {
          await client.query(`UPDATE ${keys} SET gap_at = NULL, gap_count = 0, gap_cause = NULL WHERE key_id = $1::bigint`, [keyId]);
          gap = undefined;
        }
      }
      // The store-wide gap is every key's: a refused history event that no engine could file under its key.
      // It is not this key's to clear (`prune` removes it once the database clock has passed it).
      if (!gap) {
        const wide = wideView(row['wide'], maxHorizon);
        if (open(wide, ts)) gap = wide;
      }
      if (held >= retention.historyLimit) refuse('history is full');
      if (!(heldBytes + size <= maxWindowBytes)) refuse(`history is full: the key's events would take more than maxWindowBytes (${maxWindowBytes} bytes)`);

      // The cached window is the key's history exactly when nothing was committed to the key's events
      // since the write it was kept after: same epoch, same key row, the generation that write set, the
      // next sequence number. Then what this call's horizon drops from it must be what it dropped from
      // the table, in events and in bytes, and what is left must be what the key's counters say, in
      // events and in bytes. Anything else: not trusted. The limits above were checked against the
      // counters in the row, so a cached window is within them exactly when a loaded one would be.
      let window = cache?.take(key);
      if (cache) {
        const m = window?.marks;
        let current = m !== undefined && m.epoch === row['epoch'] && m.keyId === keyId && m.gen === row['prev_gen'] && m.seq === seq - 1;
        if (current) {
          const gone = cutoff === undefined ? { events: 0, bytes: 0 } : window!.expire(cutoff);
          current = gone.events === dropped.events && gone.bytes === dropped.bytes && window!.live === held && window!.bytes === heldBytes;
        }
        if (window && !current) { window = undefined; cache.count('stale'); }
        else cache.count(window ? 'hits' : 'misses');
      }
      const marks = { epoch: text(row['epoch'], 'store epoch'), keyId, gen: text(row['gen'], 'key generation'), seq };

      const current = decodeEvent(encoded, ts);
      let decision: Decision | undefined;
      if (request.decide) {
        if (!window) {
          const loaded = await this.load(client, keyId, cutoff, retention.historyLimit, maxWindowBytes - size, refuse);
          window = new CachedWindow(marks, loaded.events, loaded.sizes);
        }
        // Only a window that will be kept is worth indexing: without the cache, every decision rescans what it just read.
        const index = cache ? window.indexFor(indexer) : undefined;
        window.append(current, size);
        const view: HistoryWindow = index ? { events: window.events, start: window.head, index } : { events: window.events, start: window.head };
        decision = await (gap ? request.decide(view, current, gap) : request.decide(view, current));
      } else window?.append(current, size);
      await client.query(
        `INSERT INTO ${events} (key_id, seq, ts, event, size, decision, idem, policy) VALUES ($1::bigint, $2::bigint, $3::bigint, $4::text, $8::bigint, $5::text, $6::text, $7::text)`,
        [keyId, String(seq), String(ts), encoded, decision ? decisionOut(decision) : null, idem, decision ? policy : null, String(size)],
      );
      await hooks.at?.('inserted', client);
      if (cache && window) { window.marks = marks; kept = window; }
      const result: PostgresRecordResult = decision ? { recorded: true, decision, ts, seq } : { recorded: true, ts, seq };
      if (ahead > 0) result.clockAheadSeconds = ahead;
      return result;
    });
    // A refusal is a rollback: the key was stamped and pruned inside the transaction, and refused means nothing changed.
    // Whatever window the call took out of the cache is not put back unless the commit was confirmed.
    return work.then((result) => {
      if (kept) this.cache?.put(key, kept);
      this.settle(wrote);
      return result;
    }, (e: unknown): PostgresRecordResult => {
      if (e instanceof Refusal) return { recorded: false, reason: e.message };
      throw e;
    });
  }

  /** What the window cache holds and how it has fared. Undefined when the cache is off. */
  cacheStats(): WindowCacheStats | undefined {
    return this.cache?.stats();
  }

  /**
   * Make every engine, in every process, forget the windows it has cached for
   * this store, by giving the store a new epoch. For an operator who changed
   * the tables by hand or restored them: do it in the transaction that makes
   * the change, or with every engine stopped. See docs/incremental.md.
   */
  async invalidateCaches(): Promise<void> {
    affected(await this.query(`UPDATE ${this.t.meta} SET epoch = gen_random_uuid(), updated_at = now()`, []), 'invalidate caches');
    this.cache?.clear();
  }

  /**
   * One key's live events, oldest first, for a decision. Bounded in the
   * database, whatever the key's counters say: at most `mostEvents` rows, and
   * no event past the point where the running total of their sizes (the
   * size each was recorded with) exceeds `mostBytes`. A key over either bound
   * is full, and the decision is not made.
   */
  private async load(client: PgClient, keyId: string, cutoff: number | undefined, mostEvents: number, mostBytes: number, refuse: (reason: string) => never): Promise<{ events: Event[]; sizes: number[] }> {
    const { events } = this.t;
    // LIMIT NULL is no limit.
    const most = Number.isSafeInteger(mostEvents) ? String(Math.max(mostEvents, 0)) : null;
    const live = cutoff === undefined ? '' : 'AND ts >= $3::bigint';
    const params = cutoff === undefined ? [keyId, most] : [keyId, most, String(cutoff)];
    let rows: Record<string, unknown>[];
    if (Number.isSafeInteger(mostBytes)) {
      const b = `$${params.length + 1}::bigint`;
      // `run` is the size of the window up to and including each row. The first row that takes it over the
      // bound comes back without its event, as the sign that there is more; nothing after it comes back at all.
      rows = (await client.query(
        `SELECT ts::text AS ts, size::text AS size, CASE WHEN run <= ${b} THEN event END AS event
           FROM (SELECT seq, ts, event, size, sum(size) OVER (ORDER BY seq) AS run
                   FROM ${events} WHERE key_id = $1::bigint ${live} ORDER BY seq LIMIT $2::bigint) w
          WHERE run - size <= ${b} ORDER BY seq`,
        [...params, String(Math.max(mostBytes, 0))],
      )).rows;
    } else {
      rows = (await client.query(`SELECT ts::text AS ts, size::text AS size, event FROM ${events} WHERE key_id = $1::bigint ${live} ORDER BY seq LIMIT $2::bigint`, params)).rows;
    }
    if (rows.length >= mostEvents) refuse('history is full');
    const window: Event[] = [], sizes: number[] = [];
    for (const r of rows) {
      if (r['event'] === null || r['event'] === undefined) refuse('history is full: the key\'s events take more than maxWindowBytes');
      window.push(decodeEvent(text(r['event'], 'event'), int(r['ts'], 'timestamp')));
      // The size recorded with the event: what the key's `bytes` is the sum of.
      sizes.push(int(r['size'], 'event size'));
    }
    return { events: window, sizes };
  }

  /**
   * Delete one key's events older than `cutoff` and fix its counters. Walks
   * the key's primary key from the oldest event and stops at the first live
   * one, so it costs O(deleted), and it can only ever delete expired events.
   * `newGeneration`: the caller has not already given the key's events a new
   * generation in this transaction (`record` has, `prune` has not).
   */
  private async expire(client: PgClient, keyId: string, cutoff: number, nextSeq: number, newGeneration: boolean): Promise<{ events: number; bytes: number }> {
    const { keys, events } = this.t;
    const r = await client.query(
      `WITH gone AS (
         DELETE FROM ${events} WHERE key_id = $1::bigint AND seq < COALESCE(
           (SELECT seq FROM ${events} WHERE key_id = $1::bigint AND ts >= $2::bigint ORDER BY seq LIMIT 1), $3::bigint)
         RETURNING size),
       total AS (SELECT count(*) AS n, COALESCE(sum(size), 0) AS size FROM gone)
       UPDATE ${keys} k SET live = k.live - total.n, bytes = k.bytes - total.size${newGeneration ? ', gen = gen_random_uuid()' : ''} FROM total
        WHERE k.key_id = $1::bigint AND total.n > 0 RETURNING total.n::text AS events, total.size::text AS bytes`,
      [keyId, String(cutoff), String(nextSeq)],
    );
    if (r.rows.length === 0) return { events: 0, bytes: 0 };
    const row = one(r, 'expire');
    return { events: int(row['events'], 'expired events'), bytes: int(row['bytes'], 'expired bytes') };
  }

  /**
   * Record that a history event of `key` was refused: open a gap on the key,
   * or add to the one it has. Its own short transaction under the key's lock
   * (waited for with `gapLockTimeoutMs`), so it stands whatever became of the
   * event's transaction. The gap is dated by the key's clock or the database
   * clock, whichever is later: no earlier than anything the lost event could
   * have been stamped with.
   *
   * The loss is put on this process's pending list before the database is
   * asked, and taken off when a commit that wrote it is confirmed. So if the
   * gap cannot be written now, this rejects with a `GapNotRecordedError` and
   * the gap stays pending: the next transaction this process gets on the key
   * writes it before it decides anything, and a background retry writes it
   * without waiting for one.
   */
  async openGap(key: string, cause: string, retention: Pick<Retention, 'maxHorizon'>): Promise<HistoryGap> {
    const k = checkedKey(key), why = causeOut(cause), maxHorizon = own(retention, 'maxHorizon');
    const view = (row: Record<string, unknown>): HistoryGap => gapView(k, int(row['gap_at'], 'gap time'), int(row['gap_count'], 'gap count'), why, maxHorizon);
    // Where the loss is kept meanwhile: under its key, or (no room for another key) as the pending store-wide gap.
    const loss = this.closed ? undefined : this.keep(k, why, 'not attempted yet');
    const kept = loss?.key;
    try {
      // Kept under its own key, the write is of everything pending on the key. Kept store-wide, this is an
      // attempt to file this one loss under its key after all, and the store-wide gap is left to the others.
      const row = await this.writeNow(k, why, kept === k ? 0 : 1, kept === k, true);
      if (loss && kept !== k) this.settleOne(loss);
      return view(row!);
    } catch (e) {
      const error = messageOf(e);
      if (kept === undefined) throw new GapNotRecordedError(error, k, false);
      const p = this.pending.get(kept);
      if (p) {
        p.error = errorKept(error);
        this.schedule();
        throw new GapNotRecordedError(error, kept, true);
      }
      // Not pending any more: another call on the key wrote it meanwhile, with its own. Say what the key has now.
      let now: HistoryGap | undefined;
      try { now = (await this.gaps(retention, { key: k }))[0]; } catch { /* the original error is the one to report */ }
      if (now) return now;
      throw new GapNotRecordedError(error, k, false);
    }
  }

  /**
   * One statement: open a gap on `key`, or add `n` refused events to the one
   * it has. The caller holds the key's lock. The store-wide gap is about keys
   * unknown, so it is dated no earlier than any key's clock (a scan of the
   * keys: this is the path for when something has already gone badly wrong).
   */
  private async writeGap(client: PgClient, key: string, cause: string, n: number): Promise<Record<string, unknown>> {
    const { keys } = this.t;
    const clock = this.clock(5);
    const latest = key === STORE_WIDE ? `GREATEST(${clock.sql}, COALESCE((SELECT max(last_ts) FROM ${keys}), ${clock.sql}))` : clock.sql;
    const returning = `RETURNING gap_at::text AS gap_at, gap_count::text AS gap_count, gap_cause, ${this.bound}`;
    const values = [this.keyHash(key), key, cause, String(n), ...clock.values];
    let r = await client.query(
      `UPDATE ${keys} SET gap_at = GREATEST(COALESCE(gap_at, last_ts), last_ts, ${latest}), gap_count = gap_count + $4::bigint, gap_cause = $3::text
        WHERE key_hash = $1::bigint AND key = $2::text ${returning}`,
      values,
    );
    if (r.rows.length === 0) {
      r = await client.query(
        `INSERT INTO ${keys} (key_hash, key, last_ts, last_seq, live, bytes, gap_at, gap_count, gap_cause)
         VALUES ($1::bigint, $2::text, ${clock.sql}, 0, 0, 0, ${latest}, $4::bigint, $3::text) ${returning}`,
        values,
      );
    }
    const row = one(r, 'open gap');
    this.checkBinding(row);
    return row;
  }

  /**
   * Write what is pending for `key` and for the store as a whole, inside the
   * caller's transaction; the caller holds `key`'s lock. Returns what was
   * written, for `settle` once the commit is confirmed. The store-wide row has
   * a lock of its own, always taken after a key's and never before one.
   *
   * Two calls can each write the same pending loss, when the second gets the
   * key's lock before this process has heard that the first committed. A
   * gap's count can therefore be too high; it is never too low.
   */
  private async writePending(client: PgClient, key: string | undefined): Promise<Wrote[]> {
    const wrote: Wrote[] = [];
    for (const k of key === undefined || key === STORE_WIDE ? [STORE_WIDE] : [key, STORE_WIDE]) {
      const entry = this.pending.get(k);
      if (!entry) continue;
      const upTo = entry.total, n = outstanding(entry);
      if (k !== key) await this.lock(client, this.lockId(STORE_WIDE));
      await this.writeGap(client, k, entry.cause, n);
      wrote.push({ key: k, entry, upTo });
    }
    return wrote;
  }

  /**
   * A transaction of its own that writes a gap on `key`: `extra` refused
   * events and whatever is pending for the key, and (`withWide`) the pending
   * store-wide gap. Resolves with the key's gap columns when `needRow`.
   */
  private async writeNow(key: string, cause: string | undefined, extra: number, withWide: boolean, needRow: boolean): Promise<Record<string, unknown> | undefined> {
    let wrote: Wrote[] = [];
    const { keys } = this.t;
    const row = await this.transaction(async (client) => {
      wrote = [];
      await this.lock(client, this.lockId(key), this.gapLockTimeout);
      const entry = this.pending.get(key);
      const upTo = entry ? entry.total : 0;
      const n = extra + (entry ? outstanding(entry) : 0);
      let row: Record<string, unknown> | undefined;
      if (n > 0) {
        row = await this.writeGap(client, key, cause ?? entry!.cause, n);
        if (entry) wrote.push({ key, entry, upTo });
      } else if (needRow) {
        // Everything pending on the key was written by another call. What the key has now is the answer; if that
        // is nothing (acknowledged since), the refused event this call is about opens the gap again.
        const r = await client.query(`SELECT gap_at::text AS gap_at, gap_count::text AS gap_count, gap_cause, ${this.bound} FROM ${keys} WHERE key_hash = $1::bigint AND key = $2::text AND gap_at IS NOT NULL`, [this.keyHash(key), key]);
        row = r.rows.length === 1 ? r.rows[0]! : await this.writeGap(client, key, cause ?? '', 1);
        this.checkBinding(row);
      }
      if (withWide && key !== STORE_WIDE && this.pending.has(STORE_WIDE)) wrote.push(...await this.writePending(client, undefined));
      return row;
    });
    this.settle(wrote);
    return row;
  }

  /** Put one refused history event on the pending list. Returns where: the key and entry it is kept under, and its number there. */
  private keep(key: string, cause: string, error: string): Loss {
    if (this.pending.size === 0) this.retry.delay = RETRY_FIRST_MS;
    let entry = this.pending.get(key);
    if (!entry) {
      const keys = this.pending.size - (this.pending.has(STORE_WIDE) ? 1 : 0);
      // No room to remember which key: the loss is not dropped, so it becomes every key's.
      if (key !== STORE_WIDE && keys >= this.maxPendingGaps) return this.keep(STORE_WIDE, cause, error);
      entry = { total: 0, written: 0, filed: new Set(), cause, error };
      this.pending.set(key, entry);
    }
    entry.total++;
    entry.cause = cause;
    entry.error = errorKept(error);
    return { key, entry, n: entry.total };
  }
  /** The losses of `entry` up to number `upTo` are dealt with: off the list with them, and with the entry when nothing later is on it. */
  private dealtWith(key: string, entry: Pending, upTo: number): void {
    // The entry as it was: one made since, for the same key, holds losses this is not about.
    if (this.pending.get(key) !== entry) return;
    if (upTo > entry.written) {
      entry.written = upTo;
      for (const n of entry.filed) if (n <= upTo) entry.filed.delete(n);
    }
    while (entry.filed.delete(entry.written + 1)) entry.written++;
    if (entry.written >= entry.total) this.pending.delete(key);
  }
  /** A commit that wrote these is confirmed: they are in the database. */
  private settle(wrote: readonly Wrote[]): void {
    for (const w of wrote) this.dealtWith(w.key, w.entry, w.upTo);
  }
  /**
   * One loss that was kept store-wide, for want of room, is in the database
   * under its own key after all. That one and no other: a loss kept since is
   * still pending, whatever has happened to this one's entry meanwhile.
   */
  private settleOne(loss: Loss): void {
    if (this.pending.get(loss.key) !== loss.entry || loss.n <= loss.entry.written) return;
    loss.entry.filed.add(loss.n);
    this.dealtWith(loss.key, loss.entry, loss.entry.written);
  }

  /** Try again later: one attempt at every pending gap, then a longer wait, for as long as any is pending. */
  private schedule(): void {
    if (this.closed || this.retry.timer !== undefined || this.retry.running !== undefined || this.pending.size === 0) return;
    const timer = setTimeout(() => {
      this.retry.timer = undefined;
      this.retry.running = this.flush().then(() => {
        this.retry.running = undefined;
        this.schedule();
      });
    }, this.retry.delay);
    // Pending gaps do not keep a process alive: `close()` is what reports them.
    timer.unref();
    this.retry.timer = timer;
    this.retry.delay = Math.min(this.retry.delay * 2, RETRY_MOST_MS);
  }
  /** One attempt at each pending gap, the store-wide one first, one transaction at a time. Never rejects. */
  private async flush(): Promise<void> {
    const keys = [...this.pending.keys()].sort((a, b) => Number(b === STORE_WIDE) - Number(a === STORE_WIDE));
    for (const key of keys) {
      // An operator is clearing gaps: what was pending is being acknowledged, not written behind that statement's back.
      if (this.clearing > 0) return;
      const entry = this.pending.get(key);
      if (!entry) continue;
      try { await this.writeNow(key, undefined, 0, false, false); } catch (e) {
        entry.error = errorKept(messageOf(e));
        // A key that is busy (lock_timeout, SQLSTATE 55P03) says nothing about the next key. Anything else does: stop until the next round.
        if (own(e as { code?: unknown }, 'code') !== '55P03') return;
      }
    }
  }

  /** The gaps this process has not been able to write to the database yet. It is denying those keys; other processes are not. */
  pendingGaps(): PendingGap[] {
    const out: PendingGap[] = [];
    for (const key of this.pending.keys()) {
      const gap = this.pendingOn(key);
      if (gap) out.push(gap);
    }
    return out;
  }
  private pendingOn(key: string): PendingGap | undefined {
    const entry = this.pending.get(key);
    if (!entry) return undefined;
    const gap: PendingGap = { key, cause: entry.cause, count: outstanding(entry), error: entry.error };
    if (key === STORE_WIDE) gap.storeWide = true;
    return gap;
  }
  /** The pending gap that bears on `key`: its own, or the pending store-wide one. Two lookups, however many are pending. */
  pendingGap(key: string): PendingGap | undefined {
    if (this.pending.size === 0) return undefined;
    return this.pendingOn(key) ?? this.pendingOn(STORE_WIDE);
  }

  /**
   * Stop the background retry, try once more to write every pending gap, and
   * resolve with the ones that still could not be written: lost when the
   * process ends, unless the caller acts on them. Afterwards the store
   * records nothing. The pool is the caller's, and stays open.
   */
  async close(): Promise<PendingGap[]> {
    this.closed = true;
    if (this.retry.timer !== undefined) clearTimeout(this.retry.timer);
    this.retry.timer = undefined;
    await this.retry.running;
    if (this.pending.size > 0) await this.flush();
    return this.pendingGaps();
  }

  /**
   * Clear the gap of one key, under its lock. Returns what was cleared, or
   * null when the key had no gap. `STORE_WIDE` (`'*'`) names the store-wide
   * gap. A gap this process still had pending for the key is cleared with it.
   */
  async acknowledgeGap(key: string, retention: Pick<Retention, 'maxHorizon'> = {}, seen?: HistoryGap | PendingGap): Promise<HistoryGap | null> {
    const k = checkedKey(key);
    const saw = seen === undefined ? undefined : seenGap(seen);
    if (saw && saw.key !== k) throw new DogwoodError(`acknowledgeGap: the gap seen is of ${saw.key === STORE_WIDE ? 'the whole store' : 'another partition key'}`);
    const { keys } = this.t;
    const lockId = this.lockId(k), keyHash = this.keyHash(k);
    let wrote: Wrote[] = [];
    const cleared = await this.transaction(async (client) => {
      wrote = [];
      await this.lock(client, lockId);
      const bound = one(await client.query(`SELECT ${this.bound}`, []), 'binding');
      this.checkBinding(bound);
      const entry = this.pending.get(k);
      if (saw?.pending) {
        // Under the key's lock no write of it is in progress: it is pending as it stands, or has been written or added to, and then stays.
        if (!entry || !sameGap({ cause: entry.cause, count: outstanding(entry) }, saw)) return null;
        wrote.push({ key: k, entry, upTo: entry.total });
        return { key: k, cause: entry.cause, count: outstanding(entry), ...(k === STORE_WIDE ? { storeWide: true as const } : {}) };
      }
      // What this process still had pending for the key is part of what is acknowledged: written, then cleared with the rest.
      if (entry && !saw) {
        const upTo = entry.total;
        await this.writeGap(client, k, entry.cause, outstanding(entry));
        wrote.push({ key: k, entry, upTo });
      }
      const r = await client.query(
        `WITH old AS (SELECT key_id, gap_at, gap_count, gap_cause FROM ${keys} WHERE key_hash = $1::bigint AND key = $2::text AND gap_at IS NOT NULL
                        AND ($3::bigint IS NULL OR (gap_count = $3::bigint AND COALESCE(gap_cause, '') = $4::text AND ($5::bigint IS NULL OR gap_at = $5::bigint))) FOR UPDATE)
         UPDATE ${keys} k SET gap_at = NULL, gap_count = 0, gap_cause = NULL FROM old WHERE k.key_id = old.key_id
         RETURNING old.gap_at::text AS gap_at, old.gap_count::text AS gap_count, old.gap_cause AS gap_cause`,
        [keyHash, k, saw ? String(saw.count) : null, saw ? saw.cause : null, saw?.at === undefined ? null : String(saw.at)],
      );
      if (r.rows.length === 0) return null;
      const row = one(r, 'acknowledge gap');
      return gapView(k, int(row['gap_at'], 'gap time'), int(row['gap_count'], 'gap count'), typeof row['gap_cause'] === 'string' ? row['gap_cause'] : '', own(retention, 'maxHorizon'));
    });
    this.settle(wrote);
    return cleared;
  }

  /**
   * Clear every gap `filter` names (all of them, the store-wide one
   * included, without a filter). Resolves with how many were cleared. What
   * this process had pending when this was called is cleared with them, and
   * counted (a key with both counts twice).
   *
   * One statement clears every key that no transaction is writing to at that
   * moment. It waits for nobody: it holds many rows at once, and waiting for
   * one while holding others could deadlock with a decision. The keys it
   * passed over (at most one or two a transaction in progress) are then
   * cleared one at a time, each under its own lock. If one of those cannot be
   * had in time this rejects, with the others cleared; call it again.
   *
   * Nothing lost after that statement began is cleared: a loss that arrives
   * while this runs stays pending, or changes its key's gap, which then
   * stands, earlier losses and all. Nor is a pending gap cleared that another transaction (a call on the key, the one write the
   * background retry may have begun) is writing at this moment: it commits
   * after this, and its key has a gap again. Look at `gaps()` and
   * `pendingGaps()` afterwards.
   */
  async acknowledgeGaps(filter?: GapFilter): Promise<number> {
    const query = gapQuery(filter), { cause } = query;
    const inDatabase = query.seen?.filter((g) => !g.pending);
    // What is acknowledged of the pending list is what is on it now, before the database is asked.
    const acknowledged = [...this.pending].filter(([key, entry]) => query.names(key, { cause: entry.cause, count: outstanding(entry) }, true)).map(([key, entry]): Wrote => ({ key, entry, upTo: entry.total }));
    const { keys } = this.t;
    const named = `gap_at IS NOT NULL AND ($1::text IS NULL OR left(gap_cause, char_length($1::text)) = $1::text)
                         AND ($2::json IS NULL OR (key, gap_at::text, gap_count::text, COALESCE(gap_cause, '')) IN (SELECT s.key, s.at, s.count, s.cause FROM json_to_recordset($2::json) AS s(key text, at text, count text, cause text)))`;
    const wanted = inDatabase && JSON.stringify(inDatabase.map((g) => ({ key: g.key, at: String(g.at), count: String(g.count), cause: g.cause })));
    const none = 'gap_at = NULL, gap_count = 0, gap_cause = NULL';
    this.clearing++;
    try {
      const busy: { key: string; at: string; count: string }[] = [];
      let cleared = await this.transaction(async (client) => {
        busy.length = 0;
        this.checkBinding(one(await client.query(`SELECT ${this.bound}`, []), 'binding'));
        const r = await client.query(
          // `seen` is what this statement's snapshot shows; `free` is the same rows as they are once locked. A gap that changed in between holds a later loss, and stands.
          `WITH seen AS MATERIALIZED (SELECT key_id, key, gap_at, gap_count FROM ${keys} WHERE ${named}),
                free AS MATERIALIZED (SELECT key_id, gap_at, gap_count FROM ${keys} WHERE ${named} FOR NO KEY UPDATE SKIP LOCKED),
                cleared AS (UPDATE ${keys} k SET ${none} FROM free JOIN seen USING (key_id, gap_at, gap_count) WHERE k.key_id = free.key_id RETURNING 1)
           SELECT (SELECT count(*) FROM cleared)::text AS n, b.key, b.gap_at::text AS gap_at, b.gap_count::text AS gap_count FROM (SELECT 1) AS one
             LEFT JOIN (SELECT * FROM seen WHERE NOT EXISTS (SELECT 1 FROM free WHERE free.key_id = seen.key_id)) b ON true`,
          [cause ?? null, wanted ?? null],
        );
        if (r.rows.length === 0) throw new DogwoodError('acknowledge gaps: the database returned nothing');
        for (const row of r.rows) if (row['key'] !== null && row['key'] !== undefined) busy.push({ key: text(row['key'], 'key'), at: text(row['gap_at'], 'gap_at'), count: text(row['gap_count'], 'gap_count') });
        return int(r.rows[0]!['n'], 'gaps cleared');
      });
      for (const { key, entry, upTo } of acknowledged) {
        // Written by another transaction since: it is in the database, and was cleared there or stands.
        if (this.pending.get(key) !== entry || upTo <= entry.written) continue;
        this.dealtWith(key, entry, upTo);
        cleared++;
      }
      for (const { key, at, count } of busy) {
        cleared += await this.transaction(async (client) => {
          await this.lock(client, this.lockId(key), this.gapLockTimeout);
          this.checkBinding(one(await client.query(`SELECT ${this.bound}`, []), 'binding'));
          return affected(await client.query(`UPDATE ${keys} SET ${none} WHERE key_hash = $1::bigint AND key = $2::text AND gap_at = $3::bigint AND gap_count = $4::bigint`, [this.keyHash(key), key, at, count]), 'acknowledge gaps');
        });
      }
      return cleared;
    } finally {
      this.clearing--;
      // Whatever is still pending is the retry's again.
      this.schedule();
    }
  }

  /**
   * The open gaps, oldest key first: every key with a gap that its clock (the
   * later of its last stamp and the database clock) has not passed. A plain
   * read. At most `limit` (default 1000); pass `key` for one key's.
   */
  async gaps(retention: Pick<Retention, 'maxHorizon'> = {}, options: { key?: string; limit?: number } = {}): Promise<HistoryGap[]> {
    const { keys } = this.t;
    const limit = own(options, 'limit') ?? 1000;
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new DogwoodError('limit must be a positive integer');
    const key = own(options, 'key');
    const horizon = own(retention, 'maxHorizon');
    if (horizon !== undefined && (!Number.isSafeInteger(horizon) || horizon <= 0)) throw new DogwoodError('maxHorizon must be a positive integer');
    const clock = this.clock(5);
    const r = await this.query(
      `SELECT ${this.bound}, g.key, g.gap_at::text AS gap_at, g.gap_count::text AS gap_count, g.gap_cause
         FROM (SELECT 1) AS one LEFT JOIN LATERAL (
           SELECT key_id, key, gap_at, gap_count, gap_cause FROM ${keys}
            WHERE gap_at IS NOT NULL
              AND ($1::bigint IS NULL OR GREATEST(last_ts, ${clock.sql}) <= gap_at + $1::bigint)
              AND ($2::bigint IS NULL OR (key_hash = $2::bigint AND key = $3::text))
            ORDER BY key_id LIMIT $4::integer) g ON true
        ORDER BY g.key_id`,
      [horizon === undefined ? null : String(horizon), key === undefined ? null : this.keyHash(checkedKey(key)), key ?? null, limit, ...clock.values],
    );
    if (r.rows.length === 0) throw new DogwoodError('gaps: the database returned nothing');
    this.checkBinding(r.rows[0]!);
    return r.rows.filter((row) => row['key'] !== null && row['key'] !== undefined)
      .map((row) => gapView(text(row['key'], 'key'), int(row['gap_at'], 'gap time'), int(row['gap_count'], 'gap count'), typeof row['gap_cause'] === 'string' ? row['gap_cause'] : '', horizon));
  }

  /**
   * Delete every event that `maxHorizon` has expired, for keys that are not
   * being written to (a key that is written to prunes itself), and clear the
   * gaps those keys' clocks have passed. Each key is pruned in its own short
   * transaction under its own lock, so this never holds up more than one key
   * at a time. Without a horizon, deletes nothing.
   *
   * Pruning moves each key's clock up to the database clock, so it trusts
   * that clock: run while the database clock is ahead of true time, it
   * expires events early.
   */
  async prune(maxHorizon: number | undefined, options: PruneOptions = {}): Promise<PruneResult> {
    const result: PruneResult = { events: 0, keys: 0, gaps: 0, gapOnlyKeys: 0 };
    // What is left of the gaps, counted when the pruning is done: the rows that have one, and of those the keys with no event.
    const left = async (): Promise<PruneResult> => {
      const row = one(await this.query(`SELECT count(*)::text AS gaps, count(*) FILTER (WHERE live = 0 AND key <> '${STORE_WIDE}')::text AS gap_only FROM ${this.t.keys} WHERE gap_at IS NOT NULL`, []), 'count gaps');
      result.gaps = int(row['gaps'], 'gap count');
      result.gapOnlyKeys = int(row['gap_only'], 'gap-only key count');
      return result;
    };
    if (maxHorizon !== undefined && (!Number.isSafeInteger(maxHorizon) || maxHorizon <= 0)) throw new DogwoodError('maxHorizon must be a positive integer');
    const batch = own(options, 'batch') ?? 500;
    if (!Number.isSafeInteger(batch) || batch <= 0) throw new DogwoodError('batch must be a positive integer');
    // An engine bound to another definition (another max_horizon, say) must not prune this store, or claim to have.
    this.checkBinding(one(await this.query(`SELECT ${this.bound}`, []), 'prune'));
    if (maxHorizon === undefined) return left();
    const { keys, events } = this.t;
    const drop = own(options, 'dropEmptyKeys') === true;

    for (let after = '0'; ;) {
      // Candidates: keys whose oldest event has expired, keys whose gap has, and (if asked) keys with nothing left.
      const clock = this.clock(5);
      const candidates = (await this.query(
        `SELECT k.key_id::text AS key_id, k.key FROM ${keys} k
          WHERE k.key_id > $1::bigint
            AND ((k.live = 0 AND k.gap_at IS NULL AND $3::boolean)
              OR (k.gap_at IS NOT NULL AND k.gap_at < ${clock.sql} - $2::bigint)
              OR (SELECT e.ts FROM ${events} e WHERE e.key_id = k.key_id ORDER BY e.seq LIMIT 1) < ${clock.sql} - $2::bigint)
          ORDER BY k.key_id LIMIT $4::integer`,
        [after, String(maxHorizon), drop, batch, ...clock.values],
      )).rows;
      if (candidates.length === 0) return left();

      for (const c of candidates) {
        const keyId = text(c['key_id'], 'key id');
        after = keyId;
        const done = await this.transaction(async (client) => {
          await this.lock(client, this.lockId(text(c['key'], 'key')));
          // Advance the key's clock first: what is deleted is then older than the horizon for every future stamp.
          const keyClock = this.clock(2);
          const bumped = await client.query(
            `WITH bumped AS (UPDATE ${keys} SET last_ts = GREATEST(last_ts, ${keyClock.sql}) WHERE key_id = $1::bigint
               RETURNING last_ts, last_seq, live, gap_at)
             SELECT ${this.bound}, b.last_ts::text AS last_ts, b.last_seq::text AS last_seq, b.live::text AS live, b.gap_at::text AS gap_at
               FROM (SELECT 1) AS one LEFT JOIN bumped b ON true`,
            [keyId, ...keyClock.values],
          );
          const row = one(bumped, 'prune');
          this.checkBinding(row);
          if (row['last_ts'] === null || row['last_ts'] === undefined) return { events: 0, keys: 0 }; // dropped by someone else since we looked
          const ts = int(row['last_ts'], 'timestamp');
          const dropped = await this.expire(client, keyId, ts - maxHorizon, int(row['last_seq'], 'sequence') + 1, true);
          let gapAt = intOrNull(row['gap_at'], 'gap time');
          if (gapAt !== null && ts >= gapAt + maxHorizon + 1) {
            await client.query(`UPDATE ${keys} SET gap_at = NULL, gap_count = 0, gap_cause = NULL WHERE key_id = $1::bigint`, [keyId]);
            gapAt = null;
          }
          let gone = 0;
          if (drop && gapAt === null && int(row['live'], 'event count') - dropped.events === 0) {
            // The foreign key refuses this if the counter is wrong and events remain. A key with an open gap is never dropped.
            gone = affected(await client.query(`DELETE FROM ${keys} WHERE key_id = $1::bigint AND live = 0 AND gap_at IS NULL`, [keyId]), 'drop key');
          }
          return { events: dropped.events, keys: gone };
        });
        result.events += done.events;
        result.keys += done.keys;
      }
    }
  }

  /**
   * One key's stored history, oldest first, as a plain snapshot read (no
   * lock, no retention filter, no size bound). For audit and tests, not for
   * deciding.
   */
  async read(key: string): Promise<StoredEvent[]> {
    const { keys, events } = this.t;
    const r = await this.query(
      `SELECT e.seq::text AS seq, e.ts::text AS ts, e.event, e.decision FROM ${events} e JOIN ${keys} k ON k.key_id = e.key_id
        WHERE k.key_hash = $1::bigint AND k.key = $2::text ORDER BY e.seq`,
      [this.keyHash(checkedKey(key)), key],
    );
    return r.rows.map((row) => ({
      seq: int(row['seq'], 'sequence'),
      event: decodeEvent(text(row['event'], 'event'), int(row['ts'], 'timestamp')),
      decision: decisionIn(row['decision']),
    }));
  }
}

/** Thrown inside a transaction to roll it back and refuse the event. */
class Refusal extends Error {}

/** A pending gap as a transaction wrote it: which entry, and how many of its refused events that covers. */
interface Wrote { key: string; entry: Pending; upTo: number }
/**
 * The refused events of one key whose gap is not known to be in the database.
 * They are numbered from 1 as they come: `total` have come, the first
 * `written` are dealt with (written and committed, or acknowledged), and so
 * are the later ones in `filed` (each written under its own key; only the
 * store-wide entry has any).
 */
interface Pending { total: number; written: number; filed: Set<number>; cause: string; error: string }
/** One refused event on the pending list: its number in `entry`, which was kept under `key`. */
interface Loss { key: string; entry: Pending; n: number }
/** How many refused events of `entry` are still to be written. Never 0 for an entry that is on the list. */
const outstanding = (entry: Pending): number => entry.total - entry.written - entry.filed.size;
const NOTHING: readonly Wrote[] = Object.freeze([]);

/**
 * Keys are the engine's canonical partition keys: printable ASCII, so text
 * comparison in the database is exact, and no longer than `MAX_KEY_LENGTH`,
 * so what is kept under one (a row, a pending gap) has a bound.
 */
function checkedKey(key: unknown): string {
  if (typeof key !== 'string' || !/^[\u0020-\u007e]*$/.test(key)) throw new DogwoodError('partition key is not printable ASCII; pass the key from `partitionKey`');
  return checkedKeyLength(key);
}

function checkedIdempotencyKey(key: unknown): string {
  if (typeof key !== 'string' || !/^[\u0020-\u007e]{1,128}$/.test(key)) throw new DogwoodError('an idempotency key must be 1 to 128 printable ASCII characters');
  return key;
}

function checkedPolicy(policy: unknown): string {
  if (typeof policy !== 'string' || !/^[\u0020-\u007e]{1,128}$/.test(policy)) throw new DogwoodError('a policy fingerprint must be 1 to 128 printable ASCII characters');
  return policy;
}

function checkedSeconds(n: unknown): number {
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new DogwoodError('timestamp is not an integer');
  return n;
}
