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
 * - A key's events are bounded in number (`historyLimit`) and in bytes
 *   (`maxWindowBytes`), and the window a decision loads is cut off in SQL at
 *   that many bytes, so a decision's memory is bounded before any of it is
 *   spent.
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
import { own, ownCopy } from './own.ts';
import { DEFAULT_MAX_EVENT_BYTES, DEFAULT_MAX_WINDOW_BYTES, type AsyncDecideFn, type AsyncHistoryStore, type HistoryGap, type HistoryWindow, type PruneResult, type RecordRequest, type RecordResult, type Retention } from './store.ts';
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
   * The per-process cache of decoded windows (docs/incremental.md). Default:
   * on, holding at most 200000 events and 128 MiB of stored events over at
   * most 5000 keys, least recently used dropped first; the key used last
   * always stays, so no key is too large to cache. `false` reads the key's
   * window from the database for every decision.
   */
  cache?: false | WindowCacheOptions;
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
  if (typeof r.rowCount !== 'number' || !Number.isSafeInteger(r.rowCount) || r.rowCount < 0) throw new DogwoodError(`${what}: the driver reported no row count`);
  return r.rowCount;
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
  const ok = typeof j === 'object' && j !== null && typeof j.allowed === 'boolean'
    && Array.isArray(j.rules) && j.rules.every((n) => Number.isSafeInteger(n))
    && Array.isArray(j.errors) && j.errors.every((s) => typeof s === 'string')
    && (!Object.hasOwn(j, 'code') || LIMIT_CODES.includes(j.code as LimitCode));
  if (!ok) throw new DogwoodError('stored decision is not valid');
  return Object.hasOwn(j, 'code') ? { allowed: j.allowed, rules: j.rules, errors: j.errors, code: j.code } : { allowed: j.allowed, rules: j.rules, errors: j.errors };
}
function decisionOut(d: Decision): string {
  return JSON.stringify(own(d, 'code') === undefined ? { allowed: d.allowed, rules: d.rules, errors: d.errors } : { allowed: d.allowed, rules: d.rules, errors: d.errors, code: d.code });
}

/** A gap's cause as it is stored: bounded, and nothing Postgres `text` refuses. */
function causeOut(cause: unknown): string {
  const s = (typeof cause === 'string' ? cause : messageOf(cause)).replace(/[\u0000-\u001f\u007f\ud800-\udfff]/g, ' ');
  return s.length > 500 ? `${s.slice(0, 497)}...` : s;
}
/** When a gap at `at` clears by itself: the first key time that is more than `maxHorizon` past it. */
function gapView(key: string, at: number, count: number, cause: string, maxHorizon: number | undefined): HistoryGap {
  const clearsAt = maxHorizon ? at + maxHorizon + 1 : undefined;
  return clearsAt !== undefined && Number.isSafeInteger(clearsAt) ? { key, cause, at, clearsAt, count } : { key, cause, at, count };
}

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
  private cache: WindowCache | undefined;

  constructor(options: PostgresStoreOptions) {
    // Own properties only, read once: nothing inherited can pass for an option.
    const o = ownCopy(options, ['pool', 'definition', 'schema', 'prefix', 'lockTimeoutMs', 'cache']);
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
    }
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
    client.on?.('error', onError);
    try { return await use(client, state); } finally {
      // Giving the connection back is housekeeping. If it throws, what `use` did is still what happened: a
      // commit that was confirmed stays confirmed, and an error from `use` is not replaced by this one.
      try { client.removeListener?.('error', onError); } catch { /* the pool's business */ }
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
        if (done.command !== undefined && done.command !== 'COMMIT') throw new DogwoodError(`COMMIT answered ${done.command}`);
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
  private async lock(client: PgClient, lockId: string): Promise<void> {
    if (testHooks(this).skipKeyLock) return;
    if (this.lockTimeout !== undefined) await client.query(`SELECT set_config('lock_timeout', $1::text, true)`, [this.lockTimeout]);
    await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [lockId]);
  }
  private checkBinding(row: Record<string, unknown>): void {
    if (row['schema_version'] === null || row['schema_version'] === undefined) throw new DogwoodError(`history store ${this.id} is not initialised; run migrate()`);
    const version = int(row['schema_version'], 'schema version');
    if (version !== SCHEMA_VERSION) throw new DogwoodError(`history store ${this.id} has schema version ${version}, this code needs ${SCHEMA_VERSION}; run migrate()`);
    if (row['fingerprint'] !== this.fingerprint) {
      throw new DogwoodError(`history store ${this.id} was written under a different event schema or partition definition; refusing to use it`);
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
    if (typeof maxReplayAge !== 'number' || Number.isNaN(maxReplayAge) || maxReplayAge < 0) throw new DogwoodError('maxReplayAgeSeconds must be a non-negative number');
    const maxEventBytes = own(retention, 'maxEventBytes') ?? DEFAULT_MAX_EVENT_BYTES;
    const maxWindowBytes = own(retention, 'maxWindowBytes') ?? DEFAULT_MAX_WINDOW_BYTES;
    // Encode first: an event that cannot be stored exactly never opens a transaction.
    const encoded = encodeEvent(request.event);
    // The encoding is ASCII (`asciiJson`): its length is its size in bytes.
    const size = encoded.length;
    if (!(size <= maxEventBytes)) return { recorded: false, reason: `the event is larger than maxEventBytes (${size} bytes encoded; the limit is ${maxEventBytes})` };
    const lockId = this.lockId(key), keyHash = this.keyHash(key);
    const { keys, events } = this.t;

    const refuse = (reason: string): never => { throw new Refusal(reason); };
    // With the key lock off (a test's negative control) nothing is serialized, so nothing may be cached.
    const cache = hooks.skipKeyLock ? undefined : this.cache;
    const indexer = own(request, 'indexer');
    // The window this call worked on, to go (back) into the cache once its transaction is known to have committed.
    let kept: CachedWindow | undefined;
    const work = this.transaction(async (client): Promise<PostgresRecordResult> => {
      kept = undefined;
      await this.lock(client, lockId);
      await hooks.at?.('locked', client);

      // A retry: whatever the first call committed is the answer. Nothing is stamped, written or decided.
      if (idem !== null) {
        const clock = this.clock(4);
        const seen = one(await client.query(
          `SELECT ${this.bound}, ${clock.sql}::text AS clock, k.last_ts::text AS last_ts, k.gap_at::text AS gap_at,
                  e.seq::text AS seq, e.ts::text AS ts, e.event, e.decision, e.policy
             FROM (SELECT 1) AS one
             LEFT JOIN ${keys} k ON k.key_hash = $1::bigint AND k.key = $2::text
             LEFT JOIN ${events} e ON e.key_id = k.key_id AND e.idem = $3::text`,
          [keyHash, key, idem, ...clock.values],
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
          const gapAt = intOrNull(seen['gap_at'], 'gap time');
          if (denyOnGap && gapAt !== null) {
            const keyNow = Math.max(int(seen['last_ts'], 'timestamp'), now);
            if (!(maxHorizon && keyNow >= gapAt + maxHorizon + 1)) return stale('the history of this partition key has had a gap since');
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
      const clock = this.clock(4);
      const returning = (prev: string) => `RETURNING key_id::text AS key_id, last_ts::text AS last_ts, last_seq::text AS last_seq, live::text AS live, bytes::text AS bytes,
        gap_at::text AS gap_at, gap_count::text AS gap_count, gap_cause, ${clock.sql}::text AS clock, ${this.bound},
        gen::text AS gen, ${prev} AS prev_gen, (SELECT epoch::text FROM ${this.t.meta}) AS epoch`;
      let stamped = await client.query(
        `UPDATE ${keys} k SET last_ts = GREATEST(last_ts, ${clock.sql}), last_seq = last_seq + 1, live = live + 1, bytes = bytes + $3::bigint, gen = gen_random_uuid()
          WHERE key_hash = $1::bigint AND key = $2::text ${returning(`(SELECT o.gen::text FROM ${keys} o WHERE o.key_id = k.key_id)`)}`,
        [keyHash, key, String(size), ...clock.values],
      );
      if (stamped.rows.length === 0) {
        stamped = await client.query(
          `INSERT INTO ${keys} (key_hash, key, last_ts, last_seq, live, bytes) VALUES ($1::bigint, $2::text, ${clock.sql}, 1, 1, $3::bigint) ${returning('NULL::text')}`,
          [keyHash, key, String(size), ...clock.values],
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
        if (gap.clearsAt !== undefined && ts >= gap.clearsAt) {
          await client.query(`UPDATE ${keys} SET gap_at = NULL, gap_count = 0, gap_cause = NULL WHERE key_id = $1::bigint`, [keyId]);
          gap = undefined;
        }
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
        `INSERT INTO ${events} (key_id, seq, ts, event, decision, idem, policy) VALUES ($1::bigint, $2::bigint, $3::bigint, $4::text, $5::text, $6::text, $7::text)`,
        [keyId, String(seq), String(ts), encoded, decision ? decisionOut(decision) : null, idem, decision ? policy : null],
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
   * no event past the point where the running total of their sizes exceeds
   * `mostBytes`. A key over either bound is full, and the decision is not made.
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
        `SELECT ts::text AS ts, CASE WHEN run <= ${b} THEN event END AS event
           FROM (SELECT seq, ts, event, octet_length(event) AS size, sum(octet_length(event)) OVER (ORDER BY seq) AS run
                   FROM ${events} WHERE key_id = $1::bigint ${live} ORDER BY seq LIMIT $2::bigint) w
          WHERE run - size <= ${b} ORDER BY seq`,
        [...params, String(Math.max(mostBytes, 0))],
      )).rows;
    } else {
      rows = (await client.query(`SELECT ts::text AS ts, event FROM ${events} WHERE key_id = $1::bigint ${live} ORDER BY seq LIMIT $2::bigint`, params)).rows;
    }
    if (rows.length >= mostEvents) refuse('history is full');
    const window: Event[] = [], sizes: number[] = [];
    for (const r of rows) {
      if (r['event'] === null || r['event'] === undefined) refuse('history is full: the key\'s events take more than maxWindowBytes');
      const encoded = text(r['event'], 'event');
      window.push(decodeEvent(encoded, int(r['ts'], 'timestamp')));
      // The encoding is ASCII: its length is what `octet_length` counts in the key's `bytes`.
      sizes.push(encoded.length);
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
         RETURNING octet_length(event) AS size),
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
   * or add to the one it has. Its own short transaction under the key's lock,
   * so it stands whatever became of the event's transaction. The gap is dated
   * by the key's clock or the database clock, whichever is later: no earlier
   * than anything the lost event could have been stamped with.
   */
  async openGap(key: string, cause: string, retention: Pick<Retention, 'maxHorizon'>): Promise<HistoryGap> {
    const k = checkedKey(key), why = causeOut(cause);
    const { keys } = this.t;
    const lockId = this.lockId(k), keyHash = this.keyHash(k);
    return this.transaction(async (client) => {
      await this.lock(client, lockId);
      const clock = this.clock(4);
      const returning = `RETURNING gap_at::text AS gap_at, gap_count::text AS gap_count, ${this.bound}`;
      let r = await client.query(
        `UPDATE ${keys} SET gap_at = GREATEST(COALESCE(gap_at, last_ts), last_ts, ${clock.sql}), gap_count = gap_count + 1, gap_cause = $3::text
          WHERE key_hash = $1::bigint AND key = $2::text ${returning}`,
        [keyHash, k, why, ...clock.values],
      );
      if (r.rows.length === 0) {
        r = await client.query(
          `INSERT INTO ${keys} (key_hash, key, last_ts, last_seq, live, bytes, gap_at, gap_count, gap_cause)
           VALUES ($1::bigint, $2::text, ${clock.sql}, 0, 0, 0, ${clock.sql}, 1, $3::text) ${returning}`,
          [keyHash, k, why, ...clock.values],
        );
      }
      const row = one(r, 'open gap');
      this.checkBinding(row);
      return gapView(k, int(row['gap_at'], 'gap time'), int(row['gap_count'], 'gap count'), why, own(retention, 'maxHorizon'));
    });
  }

  /**
   * Clear the gap of one key, under its lock. Returns what was cleared, or
   * null when the key had no gap.
   */
  async acknowledgeGap(key: string, retention: Pick<Retention, 'maxHorizon'> = {}): Promise<HistoryGap | null> {
    const k = checkedKey(key);
    const { keys } = this.t;
    const lockId = this.lockId(k), keyHash = this.keyHash(k);
    return this.transaction(async (client) => {
      await this.lock(client, lockId);
      const bound = one(await client.query(`SELECT ${this.bound}`, []), 'binding');
      this.checkBinding(bound);
      const r = await client.query(
        `WITH old AS (SELECT key_id, gap_at, gap_count, gap_cause FROM ${keys} WHERE key_hash = $1::bigint AND key = $2::text AND gap_at IS NOT NULL FOR UPDATE)
         UPDATE ${keys} k SET gap_at = NULL, gap_count = 0, gap_cause = NULL FROM old WHERE k.key_id = old.key_id
         RETURNING old.gap_at::text AS gap_at, old.gap_count::text AS gap_count, old.gap_cause AS gap_cause`,
        [keyHash, k],
      );
      if (r.rows.length === 0) return null;
      const row = one(r, 'acknowledge gap');
      return gapView(k, int(row['gap_at'], 'gap time'), int(row['gap_count'], 'gap count'), typeof row['gap_cause'] === 'string' ? row['gap_cause'] : '', own(retention, 'maxHorizon'));
    });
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
    const result: PruneResult = { events: 0, keys: 0 };
    if (maxHorizon !== undefined && (!Number.isSafeInteger(maxHorizon) || maxHorizon <= 0)) throw new DogwoodError('maxHorizon must be a positive integer');
    const batch = own(options, 'batch') ?? 500;
    if (!Number.isSafeInteger(batch) || batch <= 0) throw new DogwoodError('batch must be a positive integer');
    // An engine bound to another definition (another max_horizon, say) must not prune this store, or claim to have.
    this.checkBinding(one(await this.query(`SELECT ${this.bound}`, []), 'prune'));
    if (maxHorizon === undefined) return result;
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
      if (candidates.length === 0) return result;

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

/** Keys are the engine's canonical partition keys: printable ASCII, so text comparison in the database is exact. */
function checkedKey(key: unknown): string {
  if (typeof key !== 'string' || !/^[\u0020-\u007e]*$/.test(key)) throw new DogwoodError('partition key is not printable ASCII; pass the key from `partitionKey`');
  return key;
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
