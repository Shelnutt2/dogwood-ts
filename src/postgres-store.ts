/**
 * The Postgres history store. docs/stores.md has the design and its reasoning;
 * the short version:
 *
 * - One `record` call is one READ COMMITTED transaction: take the key's
 *   lock, stamp the event from the database clock, drop what `max_horizon`
 *   has expired, load the key's window, decide, insert the event with its
 *   decision, commit. Anything that throws rolls the whole thing back.
 * - The key lock is `pg_advisory_xact_lock` on a 64-bit hash of the canonical
 *   partition key. History is looked up by the full key text, so a hash
 *   collision makes two keys wait for each other and nothing else.
 * - Every statement after the lock statement takes a fresh snapshot (that is
 *   what READ COMMITTED means), so it sees everything earlier holders of the
 *   lock committed. That is the whole correctness argument, and it is why the
 *   isolation level is set explicitly and never inherited.
 *
 * This module does not import `pg`. It talks to whatever pool the caller
 * supplies, through the structural types below. It does import `node:crypto`
 * (SHA-256 for lock ids and the fingerprint), which is why it and the entry
 * point that loads it are compiled with Node's types and the core is not.
 */
import { createHash } from 'node:crypto';
import { EVENT_FORMAT, decodeEvent, encodeEvent } from './codec.ts';
import type { Decision, EngineCore } from './engine.ts';
import { DogwoodError } from './lexer.ts';
import type { AsyncDecideFn, AsyncHistoryStore, RecordRequest, RecordResult } from './store.ts';
import type { Event } from './trace.ts';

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
export interface PruneResult { /** Events deleted. */ events: number; /** Key rows deleted. */ keys: number }

/** What `PostgresStore.record` takes: a record request and, optionally, the caller's idempotency key for it. */
export interface PostgresRecordRequest extends RecordRequest<AsyncDecideFn> {
  /**
   * Names this event for retries: printable ASCII, 1 to 128 characters,
   * unique per logical event within its partition key. If the key's history
   * already holds an event recorded under it, nothing is recorded or decided
   * again: the stored timestamp, sequence and decision are returned, with
   * `replayed`. If that stored event is not this one, the call is refused.
   */
  idempotencyKey?: string;
}
export type PostgresRecordResult = RecordResult & {
  /** Nothing was written: this is what an earlier call with the same idempotency key recorded and decided. */
  replayed?: true;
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

// ---------------------------------------------------------------- test hooks

/** TEST ONLY. See `unsafeSetTestHooks`. */
export interface TestHooks {
  /**
   * Replaces the database clock with a value from the client, in seconds.
   * Called with the event being recorded, or undefined from `prune`. Exists
   * so that corpora carrying their own timestamps can be replayed, and so
   * that a clock stepping backwards can be simulated.
   */
  now?: (event: Event | undefined) => number;
  /** Replaces the 64-bit hash of a key (both the lock id and the lookup hash), to force collisions. */
  hash?: (key: string) => bigint;
  /** Called inside the transaction at the named point. Throwing injects a failure there. */
  at?: (point: 'locked' | 'stamped' | 'inserted' | 'committing', client: PgClient) => void | Promise<void>;
  /** Do not take the key lock: the negative control for the serialization test. */
  skipKeyLock?: boolean;
}
const HOOKS = new WeakMap<PostgresStore, TestHooks>();
/**
 * TEST ONLY. Deliberately not exported from `dogwood-ts/postgres`: it is the
 * one way to make the store take a timestamp from the client, and a deployed
 * gateway must never be able to reach it.
 */
export function unsafeSetTestHooks(store: PostgresStore, hooks: TestHooks): void {
  HOOKS.set(store, hooks);
}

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
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function decisionIn(v: unknown): Decision | null {
  if (v === null) return null;
  const j = JSON.parse(text(v, 'decision')) as Decision;
  const ok = typeof j === 'object' && j !== null && typeof j.allowed === 'boolean'
    && Array.isArray(j.rules) && j.rules.every((n) => Number.isSafeInteger(n))
    && Array.isArray(j.errors) && j.errors.every((s) => typeof s === 'string');
  if (!ok) throw new DogwoodError('stored decision is not valid');
  return { allowed: j.allowed, rules: j.rules, errors: j.errors };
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
  private t: { meta: string; keys: string; events: string; keysHashIdx: string; eventsIdemIdx: string };

  constructor(options: PostgresStoreOptions) {
    if (!options || typeof options.pool?.connect !== 'function') throw new DogwoodError('a pg Pool is required');
    if (typeof options.definition !== 'string' || !options.definition) throw new DogwoodError('a store definition is required');
    const schemaName = options.schema === undefined ? 'public' : options.schema;
    const prefix = options.prefix === undefined ? 'dogwood_' : options.prefix;
    const schema = identifier(schemaName, 'schema', 63);
    identifier(prefix, 'table prefix', 40);
    const table = (suffix: string) => `${schema}.${identifier(prefix + suffix, 'table name', 63)}`;
    this.t = { meta: table('meta'), keys: table('keys'), events: table('events'), keysHashIdx: identifier(`${prefix}keys_hash_idx`, 'index name', 63), eventsIdemIdx: identifier(`${prefix}events_idem_idx`, 'index name', 63) };
    if (options.lockTimeoutMs !== undefined) {
      if (!Number.isSafeInteger(options.lockTimeoutMs) || options.lockTimeoutMs <= 0) throw new DogwoodError('lockTimeoutMs must be a positive integer');
      this.lockTimeout = `${options.lockTimeoutMs}ms`;
    }
    this.pool = options.pool;
    this.id = `${schemaName}.${prefix}`;
    this.definition = options.definition;
    this.fingerprint = sha256Hex(options.definition);
  }

  /**
   * The advisory lock id for a key: 64 bits of SHA-256 over the store's name
   * and the key, so that two stores in one database do not wait on each other.
   */
  private lockId(key: string): string {
    const custom = HOOKS.get(this)?.hash;
    return (custom ? BigInt.asIntN(64, custom(key)) : sha256Int64(`dogwood-ts:lock:${this.id}\n${key}`)).toString();
  }
  /**
   * The indexed lookup hash of a key: 64 bits of SHA-256 over the key alone
   * (so renaming the schema does not orphan rows). Only ever used together
   * with a comparison of the full key text.
   */
  private keyHash(key: string): string {
    const custom = HOOKS.get(this)?.hash;
    return (custom ? BigInt.asIntN(64, custom(key)) : sha256Int64(`dogwood-ts:key\n${key}`)).toString();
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
      client.removeListener?.('error', onError);
      client.release(state.destroy);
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
        await HOOKS.get(this)?.at?.('committing', client);
        committing = true;
        const done = await client.query('COMMIT');
        // COMMIT of a transaction the server had already aborted "succeeds" with the tag ROLLBACK.
        if (done.command !== undefined && done.command !== 'COMMIT') throw new DogwoodError(`COMMIT answered ${done.command}`);
        return result;
      } catch (e) {
        if (committing) {
          state.destroy = true;
          throw new CommitOutcomeUnknownError(`commit outcome unknown: ${message(e)}`);
        }
        try { await client.query('ROLLBACK'); } catch { state.destroy = true; }
        throw e;
      }
    });
  }

  /** Take the key's lock and check, under the same statement, that the store is the one this engine was bound to. */
  private async lock(client: PgClient, lockId: string, keyed: boolean): Promise<void> {
    if (keyed && this.lockTimeout !== undefined) await client.query(`SELECT set_config('lock_timeout', $1::text, true)`, [this.lockTimeout]);
    const bound = `(SELECT fingerprint FROM ${this.t.meta}) AS fingerprint, (SELECT schema_version::text FROM ${this.t.meta}) AS schema_version`;
    this.checkBinding(one(
      keyed ? await client.query(`SELECT pg_advisory_xact_lock($1::bigint), ${bound}`, [lockId]) : await client.query(`SELECT ${bound}`, []),
      'lock',
    ));
  }
  private checkBinding(row: Record<string, unknown>): void {
    if (row['schema_version'] === null) throw new DogwoodError(`history store ${this.id} is not initialised; run migrate()`);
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
    const { meta, keys, events, keysHashIdx, eventsIdemIdx } = this.t;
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
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
      const existing = (await client.query(`SELECT schema_version::text AS schema_version, fingerprint FROM ${meta}`)).rows;
      if (existing.length > 1) throw new DogwoodError(`history store ${this.id} has more than one meta row`);
      let version = existing.length ? int(existing[0]!['schema_version'], 'schema version') : 0;
      if (version > SCHEMA_VERSION) throw new DogwoodError(`history store ${this.id} has schema version ${version}, newer than this code (${SCHEMA_VERSION})`);
      if (existing.length && existing[0]!['fingerprint'] !== this.fingerprint) {
        if (!options.allowDefinitionChange) {
          throw new DogwoodError(`history store ${this.id} was written under a different event schema or partition definition; use another schema or prefix, or pass allowDefinitionChange after checking the stored history still means the same`);
        }
        await client.query(`UPDATE ${meta} SET fingerprint = $1::text, definition = $2::text, updated_at = now()`, [this.fingerprint, this.definition]);
      }
      const steps: (() => Promise<void>)[] = [
        async () => {
          // One row per partition key ever seen: its identity, its clock and its counters.
          await client.query(`CREATE TABLE ${keys} (
            key_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            key_hash bigint NOT NULL,
            key text COLLATE "C" NOT NULL,
            last_ts bigint NOT NULL,
            last_seq bigint NOT NULL,
            live bigint NOT NULL CHECK (live >= 0)
          )`);
          // Not unique on purpose: two keys may share a hash. They are told apart by the key text.
          await client.query(`CREATE INDEX ${keysHashIdx} ON ${keys} (key_hash)`);
          await client.query(`CREATE TABLE ${events} (
            key_id bigint NOT NULL REFERENCES ${keys} (key_id),
            seq bigint NOT NULL,
            ts bigint NOT NULL,
            event text NOT NULL,
            decision text,
            idem text COLLATE "C",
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
    const hooks = HOOKS.get(this) ?? {};
    const { retention } = request;
    const key = checkedKey(request.key);
    const idem = request.idempotencyKey === undefined ? null : checkedIdempotencyKey(request.idempotencyKey);
    // Encode first: an event that cannot be stored exactly never opens a transaction.
    const encoded = encodeEvent(request.event);
    const lockId = this.lockId(key), keyHash = this.keyHash(key);
    const { keys, events } = this.t;
    // The only way a timestamp reaches SQL from this process is the test clock.
    const testNow = hooks.now ? [String(checkedSeconds(hooks.now(request.event)))] : [];
    const clock = hooks.now ? '$3::bigint' : DB_CLOCK;

    const refuse = (reason: string): never => { throw new Refusal(reason); };
    const work = this.transaction(async (client): Promise<PostgresRecordResult> => {
      await this.lock(client, lockId, !hooks.skipKeyLock);
      await hooks.at?.('locked', client);

      // A retry: whatever the first call committed is the answer. Nothing is stamped, written or decided.
      if (idem !== null) {
        const seen = await client.query(
          `SELECT e.seq::text AS seq, e.ts::text AS ts, e.event, e.decision FROM ${events} e JOIN ${keys} k ON k.key_id = e.key_id
            WHERE k.key_hash = $1::bigint AND k.key = $2::text AND e.idem = $3::text`,
          [keyHash, key, idem],
        );
        if (seen.rows.length) {
          const first = one(seen, 'idempotency key');
          if (text(first['event'], 'event') !== encoded) refuse('the idempotency key was already used for a different event on this partition key');
          const stored = decisionIn(first['decision']);
          if ((stored === null) !== (request.decide === null)) refuse('the event recorded under this idempotency key was stored as another kind');
          const was = { ts: int(first['ts'], 'timestamp'), seq: int(first['seq'], 'sequence') };
          return stored ? { recorded: true, replayed: true, decision: stored, ...was } : { recorded: true, replayed: true, ...was };
        }
      }

      // Stamp: the key's clock never runs backwards, and seq orders equal stamps.
      const returning = 'RETURNING key_id::text AS key_id, last_ts::text AS last_ts, last_seq::text AS last_seq, live::text AS live';
      let stamped = await client.query(
        `UPDATE ${keys} SET last_ts = GREATEST(last_ts, ${clock}), last_seq = last_seq + 1, live = live + 1
          WHERE key_hash = $1::bigint AND key = $2::text ${returning}`,
        [keyHash, key, ...testNow],
      );
      if (stamped.rows.length === 0) {
        stamped = await client.query(
          `INSERT INTO ${keys} (key_hash, key, last_ts, last_seq, live) VALUES ($1::bigint, $2::text, ${clock}, 1, 1) ${returning}`,
          [keyHash, key, ...testNow],
        );
      }
      const row = one(stamped, 'stamp');
      const keyId = text(row['key_id'], 'key id');
      const ts = int(row['last_ts'], 'timestamp'), seq = int(row['last_seq'], 'sequence');
      let held = int(row['live'], 'event count') - 1;
      await hooks.at?.('stamped', client);

      // Retention: nothing older than the horizon survives this write, or is visible to it.
      const cutoff = retention.maxHorizon ? ts - retention.maxHorizon : undefined;
      if (cutoff !== undefined) {
        const dropped = await this.expire(client, keyId, cutoff, seq);
        held -= dropped;
      }
      if (held >= retention.historyLimit) refuse('history is full');

      const current = decodeEvent(encoded, ts);
      let decision: Decision | undefined;
      if (request.decide) {
        // Never read more than the limit allows, even if the counter is wrong (LIMIT NULL is no limit).
        const most = Number.isSafeInteger(retention.historyLimit) ? String(Math.max(retention.historyLimit, 0)) : null;
        const rows = cutoff === undefined
          ? await client.query(`SELECT ts::text AS ts, event FROM ${events} WHERE key_id = $1::bigint ORDER BY seq LIMIT $2::bigint`, [keyId, most])
          : await client.query(`SELECT ts::text AS ts, event FROM ${events} WHERE key_id = $1::bigint AND ts >= $2::bigint ORDER BY seq LIMIT $3::bigint`, [keyId, String(cutoff), most]);
        if (rows.rows.length >= retention.historyLimit) refuse('history is full');
        const window = rows.rows.map((r) => decodeEvent(text(r['event'], 'event'), int(r['ts'], 'timestamp')));
        window.push(current);
        decision = await request.decide({ events: window, start: 0 }, current);
      }
      await client.query(
        `INSERT INTO ${events} (key_id, seq, ts, event, decision, idem) VALUES ($1::bigint, $2::bigint, $3::bigint, $4::text, $5::text, $6::text)`,
        [keyId, String(seq), String(ts), encoded, decision ? JSON.stringify({ allowed: decision.allowed, rules: decision.rules, errors: decision.errors }) : null, idem],
      );
      await hooks.at?.('inserted', client);
      return decision ? { recorded: true, decision, ts, seq } : { recorded: true, ts, seq };
    });
    // A refusal is a rollback: the key was stamped and pruned inside the transaction, and refused means nothing changed.
    return work.catch((e: unknown): PostgresRecordResult => {
      if (e instanceof Refusal) return { recorded: false, reason: e.message };
      throw e;
    });
  }

  /**
   * Delete one key's events older than `cutoff` and fix its counter. Walks
   * the key's primary key from the oldest event and stops at the first live
   * one, so it costs O(deleted), and it can only ever delete expired events.
   */
  private async expire(client: PgClient, keyId: string, cutoff: number, nextSeq: number): Promise<number> {
    const { keys, events } = this.t;
    const dropped = affected(await client.query(
      `DELETE FROM ${events} WHERE key_id = $1::bigint AND seq < COALESCE(
         (SELECT seq FROM ${events} WHERE key_id = $1::bigint AND ts >= $2::bigint ORDER BY seq LIMIT 1), $3::bigint)`,
      [keyId, String(cutoff), String(nextSeq)],
    ), 'expire');
    if (dropped) await client.query(`UPDATE ${keys} SET live = live - $2::bigint WHERE key_id = $1::bigint`, [keyId, String(dropped)]);
    return dropped;
  }

  /**
   * Delete every event that `maxHorizon` has expired, for keys that are not
   * being written to (a key that is written to prunes itself). Each key is
   * pruned in its own short transaction under its own lock, so this never
   * holds up more than one key at a time. Without a horizon, deletes nothing.
   */
  async prune(maxHorizon: number | undefined, options: PruneOptions = {}): Promise<PruneResult> {
    const result: PruneResult = { events: 0, keys: 0 };
    if (maxHorizon !== undefined && (!Number.isSafeInteger(maxHorizon) || maxHorizon <= 0)) throw new DogwoodError('maxHorizon must be a positive integer');
    const batch = options.batch ?? 500;
    if (!Number.isSafeInteger(batch) || batch <= 0) throw new DogwoodError('batch must be a positive integer');
    // An engine bound to another definition (another max_horizon, say) must not prune this store, or claim to have.
    const { meta } = this.t;
    this.checkBinding(one(await this.query(`SELECT (SELECT fingerprint FROM ${meta}) AS fingerprint, (SELECT schema_version::text FROM ${meta}) AS schema_version`, []), 'prune'));
    if (maxHorizon === undefined) return result;
    const hooks = HOOKS.get(this) ?? {};
    const { keys, events } = this.t;
    const testNow = hooks.now ? [String(checkedSeconds(hooks.now(undefined)))] : [];
    const drop = options.dropEmptyKeys === true;

    for (let after = '0'; ;) {
      // Candidates: keys whose oldest event has expired (and, if asked, keys with nothing left).
      const clock = hooks.now ? '$5::bigint' : DB_CLOCK;
      const candidates = (await this.query(
        `SELECT k.key_id::text AS key_id, k.key FROM ${keys} k
          WHERE k.key_id > $1::bigint
            AND ((k.live = 0 AND $3::boolean)
              OR (SELECT e.ts FROM ${events} e WHERE e.key_id = k.key_id ORDER BY e.seq LIMIT 1) < ${clock} - $2::bigint)
          ORDER BY k.key_id LIMIT $4::integer`,
        [after, String(maxHorizon), drop, batch, ...testNow],
      )).rows;
      if (candidates.length === 0) return result;

      for (const c of candidates) {
        const keyId = text(c['key_id'], 'key id');
        after = keyId;
        const keyClock = hooks.now ? '$2::bigint' : DB_CLOCK;
        const done = await this.transaction(async (client) => {
          await this.lock(client, this.lockId(text(c['key'], 'key')), true);
          // Advance the key's clock first: what is deleted is then older than the horizon for every future stamp.
          const bumped = await client.query(
            `UPDATE ${keys} SET last_ts = GREATEST(last_ts, ${keyClock}) WHERE key_id = $1::bigint
             RETURNING last_ts::text AS last_ts, last_seq::text AS last_seq, live::text AS live`,
            [keyId, ...testNow],
          );
          if (bumped.rows.length === 0) return { events: 0, keys: 0 }; // dropped by someone else since we looked
          const row = one(bumped, 'prune');
          const dropped = await this.expire(client, keyId, int(row['last_ts'], 'timestamp') - maxHorizon, int(row['last_seq'], 'sequence') + 1);
          let gone = 0;
          if (drop && int(row['live'], 'event count') - dropped === 0) {
            // The foreign key refuses this if the counter is wrong and events remain.
            gone = affected(await client.query(`DELETE FROM ${keys} WHERE key_id = $1::bigint AND live = 0`, [keyId]), 'drop key');
          }
          return { events: dropped, keys: gone };
        });
        result.events += done.events;
        result.keys += done.keys;
      }
    }
  }

  /**
   * One key's stored history, oldest first, as a plain snapshot read (no
   * lock, no retention filter). For audit and tests, not for deciding.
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

function checkedSeconds(n: unknown): number {
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new DogwoodError('timestamp is not an integer');
  return n;
}
