# History stores

A Dogwood decision depends on what happened before it. The history store is
where "before" lives. This page describes the store interface, the two stores
that ship, what each one guarantees, and how to run the Postgres one.

- [Partition keys](#partition-keys)
- [The interface](#the-interface)
- [The in-memory store](#the-in-memory-store)
  - [`processAsync`: order and waiting](#processasync-order-and-waiting)
- [The Postgres store](#the-postgres-store)
  - [Use](#use)
  - [Requirements](#requirements)
  - [Guarantees](#guarantees)
  - [The transaction](#the-transaction)
  - [Why this is correct under READ COMMITTED](#why-this-is-correct-under-read-committed)
  - [Timestamps](#timestamps)
  - [Retention](#retention)
  - [Information providers](#information-providers)
  - [Idempotent retries](#idempotent-retries)
  - [Schema, versions and the definition fingerprint](#schema-versions-and-the-definition-fingerprint)
  - [Failures: what the caller is told and what the database holds](#failures-what-the-caller-is-told-and-what-the-database-holds)
  - [Operating it](#operating-it)
  - [Limits](#limits)
- [Testing](#testing)

## Partition keys

An event schema can pin fields (`pin callerPrincipal: principalType(A) = principal`).
The pins that every event kind shares, and whose request-side value is the
principal, the resource or a context attribute, partition history: a request
sees only the events that carry the same values in those fields. With the
default event schema that means one history per principal. With no shared
pins there is one global history.

The engine turns the pinned values of an event into a canonical key
(`partitionKey` in `src/store.ts`): two events get the same key exactly when
the engine's value equality holds for every pinned value (sets ignore order and
duplicates, records ignore field order). The key is printable ASCII JSON, for
example `[{"entity":["Ops::Agent","alice"]}]`, or `[]` for the global history.

A store indexes events by that key, so a decision reads its own key's events
and nothing else.

## The interface

```ts
import { Engine, MemoryStore, type HistoryStore } from 'dogwood-ts';

interface HistoryStore {
  record(request: RecordRequest): RecordResult;
}
interface AsyncHistoryStore {                       // a database
  record(request: RecordRequest<AsyncDecideFn>): Promise<RecordResult>;
}

interface RecordRequest<D = DecideFn> {
  key: string;             // canonical partition key of the event
  event: Event;            // already passed the engine's conformance check
  decide: D | null;        // the pure decision step; null for history-only kinds
  retention: Retention;    // { maxHorizon?, historyLimit, monotonicTime }
}
type DecideFn = (window: HistoryWindow, event: Event) => Decision;
interface HistoryWindow { events: readonly Event[]; start: number }

type RecordResult =
  | { recorded: true; decision?: Decision; ts?: number; seq?: number }
  | { recorded: false; reason: string; nonconforming?: true };
```

A store owns the whole "record, then decide" step, because that step has to be
atomic and only the store knows how to make it so. The contract of `record`:

1. Either the event is in history and, if `decide` was given, it ran over a
   window that ends with that event and holds every earlier live event of the
   key, in order. Or nothing changed and the result says why.
2. `retention` is enforced by the store: an event older than `maxHorizon`
   (counted back from the event being recorded) is never in a window; when
   `historyLimit` is reached the event is refused, and nothing is ever dropped
   to make room; with `monotonicTime` an event earlier than the last one is
   refused, and that refusal is marked `nonconforming: true`: the event is at
   fault, not the store, and the engine words the deny as it words any
   decision event that does not conform (`nonconforming decision event:
   timestamp went backwards`). A refusal without the mark (a full store, a
   failure) is reported with its reason as it is.
3. Throwing (or rejecting) is a refusal. The engine turns it into
   `recorded: false` and, for a decision kind, a deny with the reason.
4. An asynchronous store serializes calls for one key across all of its
   clients for the whole of record-then-decide.

The engine keeps what does not depend on history: it checks the event's kind
and conformance to the event schema before any store sees it (an event that
does not conform is never recorded), computes the key, and supplies `decide`,
which is a pure function of the window, the loaded policies and the answers of
any information providers, and turns any evaluation error into a deny. A
denied request is still recorded: history records attempts.

That includes a request the decision fails closed on before any policy runs
(`src/request-conformance.ts`): one with no principal or resource in scope
where the event schema allows that, one that does not conform to its action's
schema, or one whose supplied entities do not conform. Those checks are the
first thing `decide` does, so the event is in history by then, with every
store, and a later `forbid ... formerly ...` sees the attempt, as under the
reference. Which events are recorded and which refused is therefore the same
for every store; `test/postgres/reference.pgtest.ts` checks it for Postgres
against the reference's recorded output.

One thing a synchronous store must know: under `Engine.processAsync` the
`decide` it is given may return before the verdict exists, because the verdict
is waiting for an asynchronous provider. What it returns then is a deny with
the error `the decision is still waiting for its providers`, and the engine
reaches the real verdict after `record` has returned, over its own copy of the
window. So a synchronous store must not treat the `Decision` it gets from
`decide` as final (and must never act on it). An asynchronous store is given
a `decide` that returns a promise of the final verdict.

`HistoryWindow.start` exists so that a store can evict from the front of an
array without moving it: entries before `start` are dead and are not read.
The window is valid only until the store is next written to.

To use your own synchronous store, pass it as `new Engine({ ..., store })`.

## The in-memory store

`MemoryStore` is the default. Everything is in this process's memory: nothing
is shared with another process and nothing survives a restart.

- **Indexing.** One log per partition key. A decision is given its key's log
  in place (no copy, no filtering of other keys' events).
- **`monotonicTime` is global.** An event may not be earlier than the last
  event recorded under *any* key. This is the reference's rule
  (`dogwood-ops/src/live.rs`: "one instance is one ordered history") and the
  prototype's, unchanged.
- **`max_horizon` eviction is global and costs O(evicted).** Because time is
  monotonic over the whole store, the oldest event overall sits at the head of
  an arrival queue and at the head of its own key's log, so expiring it is two
  index increments. Dead prefixes are trimmed when they reach half of an
  array, which keeps it amortized constant per evicted event. A key whose
  last event expires is forgotten. With `monotonicTime: false` nothing is
  evicted, as before.
- **`historyLimit` is global.** It counts events over all keys, after
  eviction. At the limit the event is refused ("history is full") and a
  request is denied.
- **The store keeps its own deep copy** of each event, so changing an event
  object after `process` returns does not rewrite history.

`Engine.process` stays synchronous with this store, so in one process
decisions and appends cannot interleave.

### `processAsync`: order and waiting

`Engine.processAsync` exists for policy sets whose information providers are
asynchronous ([providers.md](providers.md)). Over a synchronous store it works
like this:

- **The event is checked and appended before `processAsync` returns**, exactly
  as `process` does it. History therefore has the order of the calls,
  whichever of the two made them, and the store's clock (`monotonicTime`) sees
  timestamps in call order.
- **The verdict is what may wait.** It is evaluated against its own partition
  key's history as it stood when the event was appended: a copy of the window
  is taken at that moment if the verdict cannot be reached at once, so later
  appends, eviction and compaction do not change what it sees. The decision
  is made on the store's copy of the event, so changing the event object
  after the call changes nothing.
- **Decisions of one partition key are reached one at a time, in call order.**
  While one waits for a provider, later `processAsync` decisions on the same
  key wait behind it and their providers are not asked until their turn.
  Different keys do not wait for each other. (With no shared pins there is one
  key, and so one queue.)
- **`process` never waits.** Called on a key with decisions outstanding, its
  event is appended in call order like any other and decided at once, before
  theirs. Its verdict is still the one for its place in history.
- A provider that fails or runs out of time denies the request. The event was
  already appended and stays: `recorded: true` with a deny, as for any denied
  request.

The verdict does not depend on how calls interleave: it is a pure function of
the window the event was appended to and of the provider answers, and verdicts
do not feed back into history (a denied request is recorded like an allowed
one). `test/store-async.test.ts` replays random traces with providers that
answer after random delays, nothing awaited between calls, and requires the
outcomes of the synchronous engine on the same calls.

Two costs to know. A decision that has to wait holds a copy of its key's
window (references to the events, not copies of them) until it is decided, so
a long queue on a key with a long history costs memory in proportion to both.
And the queue is unbounded: limit what you put in flight.

## The Postgres store

History in PostgreSQL, shared by every process that points at the same
tables. Gateway replicas decide as if they were one engine; a restarted
process sees everything recorded before it stopped, with no replay.

### Use

```ts
import pg from 'pg';
import { PostgresEngine } from 'dogwood-ts/postgres';

const pool = new pg.Pool({ host, database, user, password, max: 20, statement_timeout: 10_000 });
pool.on('error', (e) => log(e));            // pg requires this for idle-connection errors

const engine = new PostgresEngine(
  { policies, schema, eventSchema },         // the same options as Engine (no `store`, no `monotonicTime`)
  { pool, schema: 'authz', prefix: 'dogwood_', lockTimeoutMs: 5000 },
);
await engine.migrate();                      // at deploy time; idempotent

const outcome = await engine.process(event); // never rejects
if (outcome.decision?.allowed === true) runTheTool();

setInterval(() => engine.prune().catch(log), 10 * 60_000);
```

`dogwood-ts/postgres` is a separate entry point. The main entry point does not
load it. Neither imports `pg`: you construct the pool and hand it in, and the
store uses only `pool.connect()`, `client.query(text, values)`,
`client.release()` and, while it holds a client, the client's `error` event.
`pg` is an optional peer dependency (`^8.11`; the tests run against 8.23.1).
`npm run pack:check` installs the built package into a project without `pg`
and runs a transaction there against a stand-in pool, and it fails if any
shipped file imports a package. The one thing the Postgres code imports from
outside the package is `node:crypto` (SHA-256 for lock ids and the
fingerprint), so this entry point needs Node; the core does not.

`process(event, { idempotencyKey? })` returns what `Engine.process` returns,
plus `ts` and `seq` (the timestamp and per-key sequence number the database
assigned) when the event was recorded, `replayed: true` when the call was a
retry that found its event already recorded
([Idempotent retries](#idempotent-retries)), and `commitUnknown: true` in the
one case described
[below](#failures-what-the-caller-is-told-and-what-the-database-holds).
Information providers go in the engine options as they do for `Engine`; there
is no separate asynchronous method, because `process` already is.

### Requirements

- **PostgreSQL 14 or later.** `migrate()` checks `server_version_num` and
  refuses older servers. Tested on 16.13 only; nothing newer than 14 is used.
- **Connections to the primary.** Not a read replica, not a statement-level
  pooler. A transaction-level pooler (PgBouncer in transaction mode) is fine:
  the store uses only transaction-scoped locks and settings, and no session
  state.
- **Isolation level: READ COMMITTED, set by the store itself** in every
  `BEGIN`. You do not configure it and your connection defaults do not matter.
- **`synchronous_commit` left on** (the default), and a synchronous standby if
  you need history to survive a failover. See [Operating it](#operating-it).
- The schema must exist. `migrate()` creates tables and an index in it, and
  needs the privilege to do so; `process` and `prune` need SELECT, INSERT,
  UPDATE and DELETE on the three tables.

### Guarantees

Each of these has a test in `test/postgres/` that fails if it is broken
(they were checked by breaking each one in turn).

1. **Append and decide are one transaction.** One `process(event)` call is one
   transaction. A verdict is computed over exactly the history that the same
   transaction commits the event into. If anything fails, the transaction
   rolls back: the event is absent, the key's clock and counters are unchanged,
   and the caller gets a refusal with the reason (a deny, for a decision kind).
2. **`allowed: true` is returned only after the database confirmed COMMIT.**
3. **Decisions on one partition key are serialized** across connections, pools
   and processes. Different keys do not wait for each other.
4. **The database stamps events.** The event's own `ts` is ignored and never
   sent. A key's timestamps never decrease, and events with equal timestamps
   have a total order (`seq`).
5. **Retention follows `max_horizon`.** An event older than the horizon is
   never in a decision's window, whether or not it has been deleted yet, and
   it is deleted by the next write to its key or by `prune()`. Without
   `max_horizon` nothing is ever deleted.
6. **Events are stored exactly.** Every value type, integers beyond 2^53,
   strings with NUL or lone surrogates, field order, entities with attributes,
   parents and tags: what a later decision reads is what was recorded.
7. **A store is bound to one event schema and partition definition.** An
   engine with a different one is refused, by `migrate`, `process` and `prune`.
8. **Hash collisions cannot mix histories.** Two keys with the same lock hash
   wait for each other; their events stay apart.
9. **Information providers are asked inside the transaction, under the key's
   lock**, each for at most its time budget. A provider that fails or runs out
   of time denies the request, and the denied request is recorded, as the
   in-memory engine records it. A connection lost while a provider is awaited
   is a refusal with nothing recorded.
10. **A retry with the same idempotency key records and decides nothing**: it
    returns what the first call committed. The same key with a different event
    is refused.

### The transaction

`PostgresStore.record`, with the statements it sends:

| Step | Statement | Notes |
|---|---|---|
| 0 | none | Encode the event. One that cannot be stored exactly is refused before any connection is used. |
| 1 | `BEGIN ISOLATION LEVEL READ COMMITTED` | |
| 2 | `SELECT set_config('lock_timeout', $1, true)` | Only with `lockTimeoutMs`. |
| 3 | `SELECT pg_advisory_xact_lock($1), (SELECT fingerprint FROM meta), (SELECT schema_version FROM meta)` | The key lock, held to the end of the transaction. The same round trip checks the store's binding. |
| 3a | `SELECT seq, ts, event, decision FROM events JOIN keys ... WHERE key_hash = $1 AND key = $2 AND idem = $3` | Only with an idempotency key. If the row exists the transaction ends here: its contents are the answer (or a refusal, if the stored event is another one). |
| 4 | `UPDATE keys SET last_ts = GREATEST(last_ts, <db clock>), last_seq = last_seq + 1, live = live + 1 WHERE key_hash = $1 AND key = $2 RETURNING ...` and, for a key seen for the first time, `INSERT INTO keys ... RETURNING ...` | The stamp. `<db clock>` is `floor(extract(epoch FROM clock_timestamp()))::bigint`. |
| 5 | `DELETE FROM events WHERE key_id = $1 AND seq < (first seq with ts >= cutoff)` | Only with `max_horizon`. Walks the key's primary key from its oldest event and stops at the first live one: O(deleted). |
| 6 | `SELECT ts, event FROM events WHERE key_id = $1 [AND ts >= cutoff] ORDER BY seq LIMIT historyLimit` | Decision kinds only. The window. |
| 7 | none | `decide(window + this event)`: the engine's decision step, in this process. Information providers are asked and awaited here, with the key locked and the transaction open. |
| 8 | `INSERT INTO events (key_id, seq, ts, event, decision, idem) VALUES (...)` | The event and the decision made about it, together, with the idempotency key if there is one. |
| 9 | `COMMIT` | The result is returned only if the server answers with the `COMMIT` tag. |

Six or seven round trips for a decision, five or six for a history-only event;
one more with an idempotency key.
If the key is full (`historyLimit`) the transaction is rolled back after step 5
and the event refused.

The decision is computed over the stored form of the event: the event is
encoded once, and the text that is inserted is also what is decoded and put
at the end of the window. So a later decision, reading the row back, sees the
same event this decision saw.

Every value is a query parameter. The only things ever interpolated into SQL
text are the schema name and table prefix, which must match
`^[a-z_][a-z0-9_]*$` (schema at most 63 characters, prefix at most 40) and are
double-quoted as well.

### Why this is correct under READ COMMITTED

The claim: of all the transactions that record on one key, each one's window
contains exactly the events of those that committed before it took the lock,
and no two of them hold the lock at once.

- Every transaction that writes a key's rows first takes
  `pg_advisory_xact_lock(h)`, where `h` is 64 bits of SHA-256 over the store's
  name and the canonical key. The lock is exclusive and is released by
  Postgres only when the transaction ends. Postgres makes a transaction's
  changes visible to new snapshots before it releases that transaction's
  locks, so whoever gets the lock next can see everything its predecessor did.
- In READ COMMITTED every statement takes a new snapshot when it starts. Steps
  4 to 8 are separate statements that start after step 3 returned, so each
  sees every earlier holder's committed work. That is the whole argument, and
  it is why the lock is a statement of its own and the window is not read in
  the same statement as the lock.
- In REPEATABLE READ or SERIALIZABLE the snapshot is taken by the first
  statement, which is the one that waits for the lock, so a waiter would
  decide over history from before it started waiting (or fail with a
  serialization error). That is why the store sets the level in `BEGIN` and
  never inherits it. `test/postgres/store.pgtest.ts` runs the threshold test
  on a pool whose sessions default to SERIALIZABLE.
- Step 4 also takes a row lock on the key's row and increments `last_seq` in
  place, and `(key_id, seq)` is the primary key of `events`. Neither is needed
  for the argument above; both turn a hypothetical locking bug into an error
  (a deny) instead of a silent double allocation.
- **Collisions.** The advisory lock is on a hash; history is not. The key's
  row is found by `key_hash = $1 AND key = $2`, comparing the full key text
  (a `text COLLATE "C"` column, so the comparison is bytewise), and events
  hang off that row's id. Two keys with the same hash therefore share a lock,
  which is harmless, and nothing else. Because both are behind the same lock,
  "look the key up, insert it if absent" is race-free without a unique
  constraint, which a long key could not have anyway.
- The advisory lock id includes the store's name (`schema.prefix`), so two
  stores in one database do not wait on each other. Advisory locks are a
  database-wide namespace: if your application also takes 64-bit advisory
  locks, a chance equal id makes the two wait for each other and nothing more.
- A transaction holds one advisory lock and then one key row, always in that
  order, so these transactions cannot deadlock with each other.

### Timestamps

The engine's `ts` is whole seconds, and windows are compared in whole seconds
(`within 1h` is 3600, inclusive). The store stamps with
`floor(extract(epoch FROM clock_timestamp()))::bigint`: the database's wall
clock, read when the statement runs, which is after the key lock was obtained
(not `now()`, which is the transaction's start time and can predate a long
wait for the lock).

- The stamp is `GREATEST(the key's last stamp, the clock)`. If the database
  clock steps backwards (an NTP correction, a failover to a server whose clock
  is behind) the key's time stands still until the clock catches up; it never
  goes back. While it stands still, windows on that key are measured from the
  clamped time, so an event can stay inside a window longer than it should by
  at most the size of the step. That errs towards seeing more history.
- Many events share one second. `seq`, a per-key counter incremented under the
  lock, orders them; the window is read `ORDER BY seq`, and `previous` means
  the event with the next lower `seq`.
- Clocks are per key. Keys do not see each other's events, so there is nothing
  for a global order to mean.
- The client's `ts` plays no part: it is zeroed before the conformance check
  and is not among the parameters of any statement.
- The test suites need to replay traces that carry their own timestamps, and
  to simulate a clock that steps back. `unsafeSetTestHooks` in
  `src/postgres-store.ts` replaces the clock with a function. It is not
  exported from `dogwood-ts/postgres`, and the package's `exports` map does
  not expose the module it lives in. There is no option, environment variable
  or constructor argument that reaches it.

### Retention

With `max_horizon = H` in the event schema (validation guarantees no policy
looks further back than `H`):

- A decision stamped `T` is given the events with `ts >= T - H`. The filter is
  in the window query itself, so it holds whether or not older rows have been
  deleted.
- Each write to a key first deletes that key's events with `ts < T - H`.
- `engine.prune()` does the same for keys that are not being written to. It
  finds keys whose oldest event is older than the database clock minus `H`
  and, for each, in a short transaction of its own under that key's lock:
  advances the key's clock to the database clock, then deletes what is older
  than that minus `H`. Advancing the clock first is what makes the deletion
  safe if the database clock later steps back: no later stamp on the key can
  be earlier than the one the deletion was measured from.
- `prune({ dropEmptyKeys: true })` also deletes the bookkeeping row of a key
  that has no events left. That row is what remembers the key's last stamp,
  so after dropping it a key that comes back starts from the clock again. With
  no events left there is nothing for a new stamp to be out of order with, but
  if you need stamps to be monotonic per key for all time (for an audit trail
  kept elsewhere, say), leave it off. It is off by default.

Without `max_horizon` nothing is ever deleted, `prune()` does nothing, and
`historyLimit` is what stops a key growing for ever.

**`historyLimit` is per key here** (default 100,000). When a key holds that
many live events, a new one is refused ("history is full"), a request on it is
denied, and the transaction is rolled back so that the refusal changes
nothing. The window query carries the same limit, so a decision never reads
more than `historyLimit` rows even if the counter has been tampered with. A
global count would need a lock that every key shares. Total size is yours to
manage: declare `max_horizon` and run `prune()`.

### Information providers

Pass `providers` in the engine options, as for `Engine`
([providers.md](providers.md)). Synchronous and asynchronous implementations
both work through `process`.

Providers are asked in step 7: after the key is locked, the event stamped and
the window read, and before the event is inserted. The engine evaluates the
decision, and when evaluation needs an answer that is not in yet it waits for
the pending calls and evaluates again with every answer so far kept (the same
loop as `Engine.processAsync`, over a window that cannot change because the
key is locked). Each call has its time budget (`providers.timeoutMs`, or the
implementation's own; 5000 ms by default) and a call that overruns it has
failed.

What that means:

- **A provider that fails, rejects or runs out of time denies the request, and
  the denied request is recorded** (`recorded: true`, a deny with the
  provider's error, a row in `events`). This is what the in-memory engine
  does: there the event is appended before any provider is asked. History
  records attempts, and an attempt whose provider was down is one; it counts
  in a later rate limit like any other denied request. The Postgres tests
  compare the two engines' outcomes field for field for a failing, a
  rejecting and a timed-out provider.
- **The key is held while providers are awaited.** Every other decision on
  that partition key, in every process, waits until this one commits: for the
  provider's answer, or for its time budget. Other keys are not affected. This
  is deliberate. Asking providers before taking the lock would let the verdict
  be computed for a history that has since changed; asking them after the
  event is committed would make "record and decide" two transactions. The
  cost is that a slow provider is a slow key. The bound on one decision is
  the provider time budget times the depth of its longest method chain (calls
  of one stage run together), so set `providers.timeoutMs` to what you can
  afford a key to wait, and `lockTimeoutMs` so that callers behind it are
  denied instead of piling up.
- **A connection is held too**, in the state Postgres calls `idle in
  transaction`. If the server ends such sessions
  (`idle_in_transaction_session_timeout`) sooner than a provider may take, the
  transaction is gone when the provider answers: the insert fails, nothing is
  recorded, and the request is denied with the reason. That is safe, but it
  makes the two engines differ (in memory the attempt would have been
  recorded), so keep that timeout above the provider time budgets.
- **A dead connection is not a crash.** `pg` reports a connection that dies
  while no statement is running by emitting `error` on the client, and an
  `error` event nobody listens to ends a Node process. The store listens for
  as long as it holds a client, so this is a failed transaction like any
  other. (Your pool still needs its own `pool.on('error', ...)` for idle
  connections, as `pg` documents.)
- Providers are not asked for a history-only event, for an event that does
  not conform, or for a retry that is replayed.
- The engine's own queue for the key (`queueLocally`) sits in front of all
  this, so in one process a busy key still occupies one connection.

### Idempotent retries

```ts
const outcome = await engine.process(event, { idempotencyKey: requestId });
if (outcome.commitUnknown) {
  // The commit may or may not have happened. Ask again, with the same key and the same event.
  const again = await engine.process(event, { idempotencyKey: requestId });
}
```

An idempotency key names one event of one partition key: printable ASCII, 1 to
128 characters, chosen by the caller (a request id). With one:

- If that partition key's history already holds an event recorded under the
  key, the call records nothing, stamps nothing, asks no provider and decides
  nothing. It returns the stored `ts`, `seq` and decision, with
  `replayed: true`. A denied request replays as denied; a history-only event
  replays as recorded.
- If the stored event is not the one now presented (anything but its
  timestamp differs), the call is refused:
  `the idempotency key was already used for a different event on this partition key`.
  Nothing is recorded. That is a bug in the caller and is not papered over.
- Otherwise the call proceeds as usual and the key is stored with the event,
  in the same transaction. A call that was rolled back or refused leaves
  nothing behind, so its retry is a first attempt.

The lookup happens under the key's lock, so duplicates that arrive together
(from any number of processes) are serialized like everything else on that
key: one records, the others replay. A unique index on
`(key_id, idem) WHERE idem IS NOT NULL` backs this in the database.

What to know before relying on it:

- **A replayed allow is the first call's grant, returned again.** It is not a
  new decision and nothing new is recorded. Use a key once per logical
  request, and treat whoever can present a key as able to read that request's
  verdict again.
- **The key is remembered as long as the event is kept.** Once `max_horizon`
  has expired the event and a write to the partition key or `prune()` has
  deleted it, the same idempotency key is a new event. Until it is deleted
  (even if already expired) a retry is still replayed. Without `max_horizon`
  it is remembered for ever.
- The scope is one store and one partition key. The same key under another
  partition key is unrelated.
- A replay is a read-only transaction, but it is still a transaction: if its
  own COMMIT is not confirmed the caller is told `commitUnknown` again.
- The in-memory store has no idempotency keys: one process with no commit to
  lose has nothing to retry.

### Schema, versions and the definition fingerprint

`migrate()` creates, under `schema` and `prefix` (defaults `public`,
`dogwood_`):

```sql
dogwood_meta   (singleton, schema_version, fingerprint, definition, created_at, updated_at)
dogwood_keys   (key_id identity primary key, key_hash bigint, key text collate "C",
                last_ts bigint, last_seq bigint, live bigint)
                index dogwood_keys_hash_idx (key_hash)
dogwood_events (key_id references dogwood_keys, seq bigint, ts bigint, event text, decision text,
                idem text collate "C", primary key (key_id, seq))
                unique index dogwood_events_idem_idx (key_id, idem) where idem is not null
```

`event` is the versioned JSON encoding from `src/codec.ts` (printable ASCII;
compound values are tagged arrays and integers are strings, so nothing is lost
to JSON numbers or key reordering). It is `text`, not `jsonb`, because `jsonb`
cannot hold `\u0000` and normalizes what it stores. Cast it in ad hoc queries
(`event::json`) if you want to look inside. `decision` is
`{"allowed":…,"rules":[…],"errors":[…]}` for decision kinds and NULL otherwise.
`idem` is the caller's idempotency key, or NULL.
`live` is the number of events the key currently holds, kept under the key
lock so that the limit check does not count rows.

`migrate()` is idempotent and safe to run from several processes at once (it
takes an advisory lock of its own). It is versioned: `schema_version` is 1; a
store with a higher version than the code knows is refused, by `migrate` and
by every transaction. `process` never migrates: on a store that has not been
migrated every event is refused with the reason.

**The fingerprint.** A stored history only means something together with the
event schema it was recorded under. `migrate()` records the SHA-256 of a
canonical description (`storeDefinition`) of:

- every event kind: whether it decides, its fields and their types, its pins;
- `max_horizon` (it decides what gets deleted);
- the partition pins, in key order;
- the versions of the key encoding and the event encoding.

Every transaction compares it (in the same statement that takes the key
lock), and a mismatch is a refusal: an engine with different pins would file
events under different keys, and one with a shorter `max_horizon` would delete
what another still needs. Comments and whitespace in the event schema do not
matter; anything else in it does.

Not in the fingerprint, on purpose: the policies and the Cedar schema
(changing them is what a deploy is), `max_window` (it limits which policies
load, not what is stored), and engine options such as `historyLimit`. Two
consequences to know: replicas with different `historyLimit` values each apply
their own; and if you change the type of an action's input in the Cedar
schema, events recorded under the old type stay in history as they were
recorded.

To change the event schema of a store that holds history, either start a new
store (another `prefix`) or, after checking that the stored history still
means the same under the new schema, run
`engine.migrate({ allowDefinitionChange: true })` once. Engines still running
with the old schema are refused from then on.

### Failures: what the caller is told and what the database holds

`process` never rejects. Whatever goes wrong, the outcome has
`recorded: false` and a `reason`, and for a decision kind a deny.

| What happened | Caller is told | In the database |
|---|---|---|
| Event does not conform, unknown kind or action | refusal, no transaction opened | nothing |
| Event holds something that cannot be stored exactly | refusal, no transaction opened | nothing |
| No connection, pool exhausted, query timeout | refusal | nothing (rolled back, or never started) |
| Waited longer than `lockTimeoutMs` (or the connection's `lock_timeout`) for the key | refusal | nothing |
| Store not migrated, newer schema version, other fingerprint | refusal | nothing |
| Key is full (`historyLimit`) | refusal ("history is full") | nothing (rolled back) |
| Any statement fails, or the process dies mid-transaction | refusal, or no answer | nothing (rolled back by the server) |
| Policy evaluation error (step budget, a failing policy) | deny with the error, `recorded: true` | the event, with the deny |
| An information provider fails, rejects or runs out of time | deny with the provider's error, `recorded: true` | the event, with the deny |
| Connection lost, or session ended by the server, while a provider is awaited | refusal | nothing (the server rolled back) |
| Idempotency key already used for a different event, or not a valid key | refusal | nothing new |
| Idempotency key already used for this event | the stored outcome, `replayed: true` | nothing new |
| COMMIT answered with anything but `COMMIT` | refusal, `commitUnknown: true` | nothing |
| **Connection lost while COMMIT was in flight** | refusal, `commitUnknown: true` | **unknown: the event may be there** |

The last row is the one case where the caller and the database can disagree,
and it is unavoidable: the server may have committed and the acknowledgement
been lost. The caller is told no, always; an allow is never inferred. If the
event was in fact committed, history holds a request that was attempted and
not carried out, which is the same thing a denied request leaves behind, but
its stored `decision` may say `allowed: true`. For a history-only event
(`response`, `error`) `commitUnknown` means the fact may or may not have been
recorded. The connection is closed, not returned to the pool.

To find out which it was, and to record the event exactly once either way,
call `process` again with the same event and the same
[idempotency key](#idempotent-retries). Without one, a retry after
`commitUnknown` can record the event twice.

### Operating it

- **Pool size.** One `process` call holds one connection for its whole
  transaction, including any wait for the key lock. By default the engine also
  queues calls for the same key inside the process (`queueLocally`), so a busy
  key occupies one connection per process however many calls are waiting on
  it, and other keys keep flowing. Size the pool for the number of *distinct
  keys* you expect to be deciding at once per process, plus headroom for
  `prune` (one connection). Keep the sum over all replicas below the server's
  `max_connections`.
- **Hot keys.** Decisions on one key run one at a time, everywhere. That is
  the guarantee, and it is also the throughput ceiling for that key: one
  transaction's duration per decision, which includes the time its
  information providers take. A global (unpinned) history is one key.
  If a single key must take more load than that, the schema needs a finer pin.
- **Bound the wait.** Pass `lockTimeoutMs`. It bounds both waits a call can
  have: in this process's queue for its key, and then for the key's lock in
  the database (one extra round trip per call to set it). A call that waits
  longer is denied with the reason. `lock_timeout` set on the pool (pg accepts
  it as a connection option) bounds only the database wait. Also set
  `statement_timeout`, pg's `query_timeout` and `connectionTimeoutMillis`.
  Without these a stuck transaction on a key makes every later call on that
  key wait for ever instead of being denied.
  `idle_in_transaction_session_timeout` bounds a client that dies holding a
  key; with information providers, keep it above their time budgets (see
  [Information providers](#information-providers)).
- **Pruning.** Writes prune their own key. Run `engine.prune()` on a timer
  (one replica is enough; several are safe) for keys that went quiet. Each key
  is pruned in its own short transaction, so pruning never holds more than one
  key at a time. Deleted rows are reclaimed by autovacuum as usual; a key with
  heavy churn is an ordinary high-churn table for vacuum purposes.
- **Durability and failover.** The store's guarantees are the database's. With
  `synchronous_commit = off`, a crash can lose events whose verdicts were
  already returned. With asynchronous replication, a failover can do the
  same: the new primary may lack the last moments of history, so a forbid
  that depended on them does not fire and a rate limit undercounts. Use
  synchronous replication if that matters. Advisory locks live in the old
  primary's memory, which is fine: every transaction that held one died with
  it. Two primaries accepting writes at once (split brain) breaks
  serialization; fence the old one.
- **Clock.** Keep the database server's clock disciplined. The store tolerates
  steps backwards (see [Timestamps](#timestamps)); a clock that jumps far
  *forwards* expires history early, as it would anywhere.
- **Deploys.** Run `migrate()` before starting engines on a new version.
  Changing policies needs nothing. Changing the event schema is a fingerprint
  change: see above.
- **Looking at history.** `engine.history(engine.keyOf(event))` returns a
  key's stored events and decisions, decoded. It is a plain snapshot read, for
  audit and debugging.
- **Editing the tables by hand** is at your own risk: keep `keys.live` equal to
  the number of rows and never reuse a `seq`.

### Limits

- **Every decision reads its key's whole window** from the database, decodes
  it and evaluates it from scratch: cost grows linearly with the number of
  live events on the key, and the database read is most of it.
  `max_horizon`, finer pins and `historyLimit` keep that bounded. A per-key
  window cache in each engine (a key's history only grows at the end and is
  only trimmed at the front, so an engine would need to fetch only what it
  has not seen) is the planned fix. It is not built, on purpose: today every
  decision is computed from what the database holds at that moment, and a
  cache must keep that true when rows change behind its back (a restore, a
  manual delete).
- **Seconds.** Timestamps are whole seconds, as in the language. Order within
  a second is by `seq`.
- **Retries are only idempotent if you pass an idempotency key**, and only
  for as long as the event is retained.
- **The keys table only grows** unless you run `prune({ dropEmptyKeys: true })`.
  It is one small row per key ever seen.
- **`historyLimit` is per key**, not a bound on the whole store.
- **Information providers hold their key, and a connection, while they are
  awaited.** The provider time budget is the bound. See
  [Information providers](#information-providers).
- **Not tested:** a real failover or a real network partition (the
  commit-in-flight cases are simulated by failing the driver call before and
  after the server sees COMMIT; a session ended by the server while a provider
  is awaited is tested for real); PostgreSQL versions other than 16.13;
  poolers; very large keys (see the benchmark suite).

## Testing

`npm test` needs no database: it covers the store interface, the in-memory
store against a naive oracle, `processAsync` ordering per partition key, the
key and event encodings, and the packaging rules (the main entry point's
import graph reaches no dependency and no Postgres code).

The Postgres tests need a server. To run them against a throwaway local
cluster (unix socket only, no TCP, `trust` for that socket alone):

```sh
export "$(scripts/pg-test-cluster.sh start | tail -1)"   # sets DOGWOOD_PG_URL
npm run test:postgres
DOGWOOD_REPO=/path/to/dogwood node test/postgres/conformance-pg.ts
scripts/pg-test-cluster.sh stop
```

The script needs PostgreSQL 14 or later server binaries (`initdb`, `pg_ctl`,
`psql`). It uses `PG_BINDIR` if set, else the ones on PATH, else
`pg_config --bindir`, else the newest under `/usr/lib/postgresql/*/bin`
(where Debian and Ubuntu put them, off PATH). The cluster lives in
`DOGWOOD_PG_DIR`, by default `${TMPDIR:-/tmp}/dogwood-ts-pg-test`, and `stop`
deletes it. CI runs exactly these commands in the `postgres` job, with the
PostgreSQL that GitHub's runner image ships: no service container and no
image.

The test files are named `*.pgtest.ts` so that `npm test` (every
`test/**/*.test.ts`) does not pick them up.

- `test/postgres/store.pgtest.ts`: one test per guarantee 1 to 8 above.
- `test/postgres/providers.pgtest.ts`: guarantee 9. Synchronous and
  asynchronous providers, a failing, a rejecting and a timed-out one compared
  with the in-memory engine, the key held while a provider is awaited, and a
  session the server ends meanwhile.
- `test/postgres/idempotency.pgtest.ts`: guarantee 10. Replays, a key reused
  for another event, both kinds of unknown commit followed by a retry,
  simultaneous duplicates from several pools, and expiry.
- `test/postgres/serialization.pgtest.ts`: many simultaneous requests on one
  key from three pools in one process and two other processes, against a
  policy that allows exactly K; `DOGWOOD_PG_SERIAL_ITERATIONS` rounds (default
  200, about half a minute; set it higher for a long run) on fresh keys and
  again on one busy key whose window expires between rounds. It also runs the
  same test with the key lock turned off and checks that it then fails.
- `test/postgres/reference.pgtest.ts`: the cases of
  `test/reference-differential.ts` (how each kind of malformed request fails
  closed, and whether it enters history) through the Postgres store: event by
  event the in-memory engine's outcome, the same number of events stored, and
  the output the reference CLI printed for the case.
- `test/postgres/conformance-pg.ts`: every Dogwood corpus that
  `npm run conformance` replays (temporal, mixed, macros, provider-only and
  the documentation examples) through the Postgres store on the test clock,
  with the corpus's provider scripts asked inside the transaction; every
  outcome must equal the in-memory engine's and the corpus's expected verdict.
  It reports the categories `npm run conformance` reports and fails on the
  same ones. Policy sets that both validators reject are loaded through the
  same test-only key (`src/internal/unvalidated.ts`) as there; like the test
  clock, it cannot be reached through the package's entry points.

Without `DOGWOOD_PG_URL` these fail with a message; they do not skip.
