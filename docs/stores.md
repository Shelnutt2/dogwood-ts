# History stores

A Dogwood decision depends on what happened before it. The history store holds
that past. This page is the guide to the two stores the package ships, to what
happens when an event does not make it into history, and to writing a store of
your own.

- [Choosing a store](#choosing-a-store)
- [Partition keys](#partition-keys)
- [What every store sees](#what-every-store-sees): [limits](#limits),
  [what an event is counted at](#what-an-event-is-counted-at)
- [History gaps](#history-gaps): [what opens one](#what-opens-a-gap),
  [dates and clearing](#how-a-gap-is-dated-and-when-it-clears),
  [watching and acknowledging](#watching-and-acknowledging-gaps),
  [the store-wide gap](#the-store-wide-gap),
  [what refused events can cost](#what-refused-events-can-cost)
- [The in-memory store](#the-in-memory-store): [heap](#sizing-the-heap),
  [`processAsync`](#processasync-order-and-waiting)
- [The Postgres store](#the-postgres-store): [setup](#setup),
  [options](#options), [requirements](#requirements),
  [guarantees](#guarantees), [the transaction](#the-transaction),
  [locking](#locking), [clock](#clock),
  [retention and pruning](#retention-and-pruning),
  [idempotent retries](#idempotent-retries),
  [providers](#providers-hold-the-key), [gaps](#gaps-in-the-postgres-store),
  [window cache](#window-cache), [schema and upgrades](#schema-and-upgrades),
  [failures](#failures), [operating it](#operating-it),
  [limitations](#limitations)
- [Writing a store](#writing-a-store)

## Choosing a store

| | `MemoryStore` (default) | `PostgresEngine` |
|---|---|---|
| Import | `@shelnutt2/dogwood-ts` | `@shelnutt2/dogwood-ts/postgres` |
| History is shared by | one process | every process on the same tables |
| After a restart | empty | complete, with no replay |
| Timestamps come from | the event's `ts` | the database clock |
| API | `process` (synchronous), `processAsync` | `process` (asynchronous) |
| Needs | nothing | Node's `node:crypto`, and PostgreSQL 14 or later |

Use the in-memory store for tests, for a single process that replays its
events on start, and where losing history on a restart is acceptable. With an
empty history a `permit` gated on the past denies, but a `forbid` gated on the
past does not fire. Use Postgres when replicas share decisions or history must
survive a restart. Anything else is [a store you write](#writing-a-store).

Declare `max_horizon` in the event schema with either store: it is what lets
old events be dropped safely, and what lets a history gap clear by itself.

## Partition keys

An event schema can pin fields, as in
`pin callerPrincipal: principalType(A) = principal`. The pins that every event
kind shares, and whose request-side value is the principal, the resource or a
context attribute, partition history: a request sees only the events that
carry the same values in those fields. The default event schema gives one
history per principal. With no shared pins there is one global history.

The engine turns the pinned values into a canonical key, which
`engine.keyOf(event)` returns. Two events have the same key exactly when the
engine's value equality holds for every pinned value. The key is printable
ASCII JSON, for example `[{"entity":["Ops::Agent","alice"]}]`, or `[]` for the
global history.

A key is at most 4,096 characters (`MAX_KEY_LENGTH`). A character outside
printable ASCII takes six of them (an emoji twelve), so with the pin
`Ops::Agent` an id can hold 4,066 ASCII characters or about 677 others. An
event whose key would be longer is refused before any store sees it, and
leaves no gap: every request that could ask about that key is refused by the
same rule.

Time, retention, limits and gaps are all per key. What happens on one key
cannot refuse, expire or deny anything on another, except where a limit of the
whole store is reached.

## What every store sees

`process` takes whatever it is handed and never throws or rejects for it.
Anything that is not a valid event is refused with a reason, before a store is
involved. What reaches a store has been through this:

- **One copy, read once.** Each field of the caller's object is read exactly
  once, as an own data property, into a detached copy that inherits nothing.
  Everything afterwards uses the copy, so changing the object after the call
  changes nothing. An accessor property, a non-plain object where plain data
  belongs, and a `ts` that is not a safe integer are refused.
- **Values are checked for what they hold.** A `long`, `decimal`, `datetime`
  or `duration` holds a bigint in the 64-bit range, an entity two strings, a
  set an array, a record a `Map` with string keys, and an `ip` a width, prefix
  and address that agree. `{ k: 'long', v: 5 }` is refused.
- **The event conforms to the event schema**, apart from its order in time,
  which is the store's to check.

Two rules follow from "history records attempts":

- A denied request is recorded like an allowed one. That includes a request
  that fails closed before any policy runs: one with no principal or resource,
  one that does not conform to its action's schema, one whose supplied
  entities do not conform to the Cedar schema, and one that carries text that
  claims to be an extension value but is not (`ip("999.0.0.1")`) in its
  context or entities.
- A refused event is not in history, and nothing else changes either: not the
  key's clock, not its counters, and no event is expired by it.

Options are read once, as own properties, when the engine is constructed.
Changing the options object later has no effect, and nothing on
`Object.prototype` is taken for an option or for a field of an event.

### Limits

Each limit refuses the event that would pass it. Nothing is ever dropped to
make room.

| Option | Default | What it bounds |
|---|---|---|
| `historyLimit` | 100,000 | events kept for one key |
| `maxEventBytes` | 4 MiB | one event, by its [size](#what-an-event-is-counted-at) |
| `maxWindowBytes` | 64 MiB | the events of one key, which is also what one decision reads |
| `new MemoryStore({ maxEvents, maxBytes })` | 1,000,000 and 512 MiB | the whole in-memory store |
| `maxPendingPerKey`, `maxPending` | 1,000 and 10,000 | decisions waiting on one key, and in all |
| `maxPendingBytes` | 256 MiB | history held by waiting `processAsync` decisions (not used by the Postgres engine) |

Independently of these, one event holds at most 100,000 values, 16 Mi string
characters and 128 levels of nesting, which are the reference's bounds. The
Postgres options have [a table of their own](#options).

At the default byte limits a key or a store is normally full by bytes before
it is full by count: a small request counts for more than a kilobyte. At
`historyLimit` or `maxWindowBytes` the key's new events are refused ("history
is full") and its requests denied; other keys are not affected.

### What an event is counted at

One number, `estimateBytes(event)`, is used for `maxEventBytes` and
`maxWindowBytes` by both stores, for `maxBytes` by the in-memory store, and by
the Postgres window cache. It is an upper estimate of what the stored copy
holds in V8's heap, computed once when the event is copied. It is not the
length of the event as text.

| What | Counted at |
|---|---|
| The event itself | 136 bytes |
| A principal or resource | 40 bytes and its two strings |
| A string | under 13 characters: 16 bytes and two a character, rounded up to 8; longer: 48 bytes and two a character |
| A `Long`, decimal, datetime or duration | 64 bytes |
| An entity reference | 48 bytes and its two strings |
| An IP address | 88 bytes |
| A set | 40 bytes, 48 for its array (32 when it is empty) and 8 a member, and the members |
| A record, and each map of fields | 40 bytes, 72 for the map and 28 for each slot of its table (a power of two, at least 4), and the fields |
| An entity's data | 80 bytes, and its attributes, parents and tags |

The estimate never undercounts. It can overcount by up to about two, because
text is counted at two bytes a character and V8 holds Latin text at one. The
engine copies strings of 13 characters or more, so that a field cut from a long
line does not keep the whole line in memory.

## History gaps

A history-only event (a `response`, an `error`) that is refused leaves later
decisions without a fact they may depend on: a `forbid` that needs it would not
fire. With `onHistoryGap: 'deny'`, the default, the engine opens a **gap** on
the event's partition key and denies every decision on that key until the gap
can no longer matter or an operator acknowledges it.

While a gap is open, a decision on its key is `allowed: false`, `rules: []`,
`code: 'history-gap'`, with an error that names the cause. No policy is
evaluated and no provider is asked. The denied request is still recorded.
Other keys are not affected, and `onPolicyError: 'skip'` does not skip it.

The cost is availability: a tool whose output does not match the schema, a
response delivered out of order or a full key locks that key.
`onHistoryGap: 'report'` turns gaps off for that engine, which then opens none
and ignores any it finds. Refusals are still reported (`recorded: false`,
`reason`, `onRefused`). That is what the reference implementation does.

### What opens a gap

A refused history-only event opens a gap, whatever it was refused for:
nonconforming, stamped behind the key's clock, over a limit, a store that
failed, a commit whose outcome is unknown. A refused request opens none; it is
already denied. An event whose kind is unknown or cannot be read may have been
either, so it is denied and also opens a gap.

The gap goes on the key the event can be attributed to:

- **With partition pins**, every pinned field must be logged, readable and
  equal to the request side it mirrors. Nothing else about the event matters.
  If a pinned field is missing, unreadable or contradicts the request, the
  event does not say whose history it belongs to. It opens no gap and is only
  reported, because believing it would let anyone lock anyone's key.
- **With no partition pins**, all history is the one key `[]`. Every refused
  event opens the gap there unless its kind is known to be a decision kind.
  That includes something that is not an event at all: `process(null)` locks
  everyone. Declare pins.

An event refused because its key would be too long opens no gap
([Partition keys](#partition-keys)).

### How a gap is dated and when it clears

A gap is `{ key, cause, count, at?, clearsAt?, storeWide? }`. `cause` is why
the latest event was refused, cut to 200 characters. `count` is how many were
refused since the gap opened. `at` is a time no earlier than any of the lost
events could have been recorded at, and `clearsAt` is
`at + max_horizon + 1`.

A gap clears when:

- an event is recorded on the key at or past `clearsAt` (that event is decided
  without the gap),
- `prune` finds the key's clock at or past it, or
- an operator [acknowledges](#watching-and-acknowledging-gaps) it.

Without `max_horizon` there is no `clearsAt`, and only acknowledging clears a
gap. The same holds in memory with `monotonicTime: false`.

In Postgres a gap is dated, when it is written, at the later of the database
clock and the key's clock. In memory the only clock is the one events carry,
so a gap is dated by the lost event's own timestamp only when that is
credible: a safe integer, not behind the key's clock and not more than
`max_horizon` ahead of it. Otherwise, and under `max_horizon` always on a key
that has no clock yet, the gap has no date and does not clear by itself until
the next event recorded on the key, or `prune(now)`, gives it one. The date is
then that time, or the latest time a lost event claimed if that is later, but
at most `max_horizon` later.

A date only ever moves later. A gap is therefore over at the latest two
horizons after the clock that dated it, whatever the lost event was stamped.
An event that is *recorded* with a timestamp far ahead is different: it moves
the key's clock there, and every earlier event on the key is then refused.
Whoever stamps events must be trusted to stamp them.

### Watching and acknowledging gaps

These methods exist on both engines. On `PostgresEngine` they return promises.

```ts
engine.gaps();                                  // every open gap
engine.gap(engine.keyOf(event));                // the gap that bears on one key, or null
engine.acknowledgeGap(key);                     // clear it; returns what was cleared, or null
engine.acknowledgeGap(key, gap);                // only if it is still the gap you looked at
engine.acknowledgeGaps();                       // clear every gap; returns how many
engine.acknowledgeGaps({ cause: 'field input.' });   // only those whose cause begins with this
engine.acknowledgeGaps({ seen: gaps });         // only these, and only if nothing was lost on them since
```

1. **Pass `onRefused` and alert on it.** Every refused event arrives there
   with its reason and outcome. Alert on any refused event that was not a
   request, above all when the outcome has `gapError`, or has neither `gap`
   nor `gapError` (it could not be attributed).
2. **Alert on `outcome.storeWideGap` and `outcome.storeFull`.** Either means
   that keys which lost nothing are being denied. Watch `gaps` and
   `gapOnlyKeys` in what `prune` returns: a growing number is refused history
   events piling up.
3. **Decide what the lost event was.** If it can be corrected and recorded,
   do that first.
4. **Acknowledge the gap you looked at.** Pass the gap (`seen`): if another
   event has been lost on the key since, nothing is cleared and the call
   returns null. A plain call also clears losses nobody has seen.

Acknowledging without replaying states that decisions may be made without the
event. It is an operator's action and does not belong in the request path. A
filter that names nothing (a misspelt field, an empty `cause`) is an error, so
a slip does not clear everything. `seen` compares count, cause and, if it had
one, date; a gap cleared and opened again with all three the same is not told
apart.

### The store-wide gap

A gap takes room. When there is none left to remember which key lost an event,
the loss is not dropped: it opens the one **store-wide gap** (`key: '*'`, the
exported `STORE_WIDE`, with `storeWide: true`).

| Where | Opens when | Denies |
|---|---|---|
| `MemoryStore` | a gap is for a key the store does not hold, and `maxBytes` has no room for another key | every key the store did not hold when it opened |
| Postgres | the database cannot be written and `maxPendingGaps` keys are already pending | every key, on every engine once it is written |
| A store without `openGap` | the engine already holds gaps for 10,000 keys | every key on that engine without a gap of its own |

It has no date until `prune(now)` gives it one (in Postgres, until it is
written). It clears when it has aged out, or through `acknowledgeGap('*')` or
`acknowledgeGaps()`.

The store-wide gap cannot say which keys it stands for. Each refused event
that went into it says its key in `outcome.lostKey`, and nothing else records
it. Log `lostKey`, and replay or settle those events before acknowledging `*`.

### What refused events can cost

Someone who can get history events refused can get decisions denied. With the
default limits:

| Setup | Refused history events it takes | Who is denied | How to recover |
|---|---|---|---|
| Pins, any store | 1 | that one key | `acknowledgeGap(key)`, or wait at most two `max_horizon`s after the gap is dated |
| No pins | 1, of any kind not known to be a request | everyone | the same, for the key `[]` |
| Pins, `MemoryStore` | 699,151 on distinct keys with short ids; 60,513 with the longest ids | everyone: the store is full (`storeFull`) and the last one opens the store-wide gap | `acknowledgeGaps()`; or `prune(now)`, which dates the gaps, and `prune(now, { dropEmptyKeys: true })` a horizon later. `acknowledgeGap('*')` alone is not enough |
| Pins, a store without gap methods | 10,001 on distinct keys | every key on that engine | `acknowledgeGaps()` or `acknowledgeGap('*')`; or `prune(now)` twice, a horizon apart |
| Pins, Postgres reachable | no number | only those keys | `acknowledgeGaps()`, or `prune()` with `max_horizon` |
| Pins, Postgres unreachable | 10,001 on distinct keys through one engine | everyone, also after the database is back | `acknowledgeGaps()` on that engine |

With pins, an event is attributed only when it names the principal of its own
request, so reaching many keys takes a host that lets one party send events as
many principals. A party that only chooses a tool's output can lock its own key.

A database outage can do the same without anybody meaning to, when more than
`maxPendingGaps` keys lose events while it lasts. Raise `maxPendingGaps` if
that many keys are written to in the longest outage you plan for. It costs at
most about 9 KB of memory a key.

## The in-memory store

`MemoryStore` is the default. Everything is in the process's memory: nothing is
shared with another process, and history, clocks and gaps are gone after a
restart. To set its limits, or to share one store between engines, pass it:

```ts
import { Engine, MemoryStore } from '@shelnutt2/dogwood-ts';

const store = new MemoryStore({ maxEvents: 1_000_000, maxBytes: 512 * 2 ** 20 }); // the defaults
const engine = new Engine({ policies, schema, eventSchema, store });
setInterval(() => engine.prune(Math.floor(Date.now() / 1000)), 60_000);           // if `ts` is Unix time
```

**Time.** With `monotonicTime` (the default) an event may not be earlier than
the last one recorded on its own key. Keys do not see each other's events, so
one key stamped ahead cannot make another key's events look late.

With `monotonicTime: false`, meant for replaying recorded traces, events are
accepted in any order and nothing is ever evicted. Under an event schema with
partition pins, a decision that reaches `previous` or `since` on a key whose
timestamps go backwards is denied with `code: 'unordered-history'`, because
those operators have no defined meaning there. `formerly`, and every operator
under a schema without partition pins, is decided as the reference's `replay`
decides it.

**Eviction.** Recording an event drops its key's events older than
`max_horizon`, counted back from it, at a cost proportional to what is dropped.
A key nobody writes to keeps its expired events in memory, invisible to
decisions, until `engine.prune(now)`. `now` is in seconds, in the epoch of your
event timestamps, and moves every key's clock up to it. With
`{ dropEmptyKeys: true }`, `prune` also forgets keys that have no event and no
open gap, and their clocks with them, so use it only when no event older than
`now` can still arrive.

**Limits of the whole store.** `maxBytes` counts everything the store holds:
each event at its size and 48 bytes for its slot, each key at 520 bytes and
its text, each gap's reason, and each index. When the store is full, every
key's new events are refused with `storeFull: true` until something expires,
is pruned or is acknowledged. Many keys together can reach these limits, so
size them for your traffic, declare `max_horizon` and run `prune`.

**Inspection.** `store.size`, `store.byteSize`, `store.keyCount` (keys with an
event), `store.keysHeld` (all keys) and `store.lastTimestampOf(key)` report
state. `store.events(key)`, `engine.plan()` and `engine.gaps()` return copies;
changing them changes nothing the engine decides from.

### Sizing the heap

The defaults fit a 1 GiB heap (`node --max-old-space-size=1024`), with room for
the decision in progress: a store filled to its default limits measures between
348 and 544 MB of heap on Node 22. Node's own default heap depends on the
machine and can be smaller. A process that runs out of heap aborts, and an
in-memory history goes with it.

To hold more, raise `maxBytes` and the heap together, and keep `maxBytes` at
half the heap or less:

```ts
// node --max-old-space-size=4096
new MemoryStore({ maxBytes: 2 * 2 ** 30, maxEvents: 4_000_000 });
```

### `processAsync`: order and waiting

`Engine.processAsync` is for policy sets with
[asynchronous information providers](providers.md). Over a synchronous store:

- **The event is checked and appended before `processAsync` returns**, as
  `process` does it. History has the order of the calls, whichever method made
  them.
- **Only the verdict waits.** It is evaluated against its key's history as it
  stood when the event was appended. An event recorded while it waits (a
  revocation, say) affects the decisions after it and not this one.
- **Decisions of one key are reached one at a time, in call order.** While one
  waits for a provider, later `processAsync` decisions on that key wait behind
  it, and their providers are not asked until their turn. Different keys do not
  wait for each other. With no shared pins there is one key and so one queue.
- **`process` never waits.** Called on a key with decisions outstanding, its
  event is appended in call order and decided at once.
- **A provider that fails or times out denies the request**, which stays
  recorded.

The queue is bounded by `maxPendingPerKey` and `maxPending`, and the history
its decisions hold by `maxPendingBytes`. Decisions waiting on one key share one
copy of its window, and they keep those events after the store has let them
expire, so `maxPendingBytes` is memory beside the store's `maxBytes`. A request
beyond any of the three is recorded and denied at once with
`code: 'queue-full'`. One window may always wait when nothing else does,
whatever its size.

## The Postgres store

History in PostgreSQL, shared by every process that points at the same tables.
Replicas decide as if they were one engine, and a restarted process sees
everything recorded before it stopped.

### Setup

```ts
import pg from 'pg';
import { PostgresEngine } from '@shelnutt2/dogwood-ts/postgres';

const pool = new pg.Pool({ host, database, user, password, max: 20, statement_timeout: 10_000 });
pool.on('error', log);                        // pg requires this for idle-connection errors

const engine = new PostgresEngine(
  { policies, schema, eventSchema, onRefused },   // as for Engine, without `store` and `monotonicTime`
  { pool, schema: 'authz', lockTimeoutMs: 5_000, onClockSkew },
);
await engine.migrate();                       // at deploy time; idempotent

const outcome = await engine.process(event);  // resolves with a refusal, whatever goes wrong
if (!outcome.recorded) log(outcome.reason, outcome.gap ?? outcome.gapError);
if (outcome.decision?.allowed === true) runTheTool();

setInterval(() => engine.prune().catch(log), 10 * 60_000);

// When the process stops:
const lost = await engine.close();            // gaps that were never written: treat as an incident
```

`pg` is an optional peer dependency (`^8.11`). The package never imports it:
you construct the pool and hand it in.

`process(event, { idempotencyKey? })` returns what `Engine.process` returns,
plus, where they apply:

| Field | Meaning |
|---|---|
| `ts`, `seq` | the timestamp and per-key sequence number the database assigned |
| `replayed: true` | the call was a retry that found its event already recorded ([Idempotent retries](#idempotent-retries)) |
| `commitUnknown: true` | COMMIT was sent and not confirmed ([Failures](#failures)) |
| `clockAheadSeconds` | the key's clock is ahead of the database's ([Clock](#clock)) |

There is no `processAsync`: `process` waits for asynchronous providers itself.

### Options

The second argument of `PostgresEngine`:

| Option | Default | Meaning |
|---|---|---|
| `pool` | required | your `pg.Pool`, connected to the primary |
| `schema` | `public` | database schema holding the tables; it must exist |
| `prefix` | `dogwood_` | table name prefix, at most 40 characters |
| `lockTimeoutMs` | none | longest wait for a key: in this process's queue, and again for the key's lock in the database |
| `gapLockTimeoutMs` | ten times `lockTimeoutMs`, if that is set | longest wait for the key's lock when writing a gap |
| `maxPendingGaps` | 10,000 | keys whose gap this engine keeps while it cannot be written |
| `queueLocally` | `true` | queue calls for one key in this process, so a busy key holds one connection |
| `maxReplayAgeSeconds` | 300 | how old a stored allow may be and still be replayed; positive and finite |
| `clockSkewToleranceSeconds` | 60 | how far ahead a key's clock may be before `onClockSkew` is called |
| `onClockSkew` | none | called with `{ key, aheadSeconds, ts }` |
| `cache` | on | the [window cache](#window-cache): `false`, or `{ maxEvents, maxBytes, maxKeys }` |

Without `lockTimeoutMs` the local queue has no time bound, and both database
waits are bounded by the connection's own `lock_timeout`, which in Postgres is no
limit unless you set one. `schema` and `prefix` must match `^[a-z_][a-z0-9_]*$`; they are
the only text interpolated into SQL, and every value is a query parameter.

### Requirements

- **PostgreSQL 14 or later.** `migrate()` refuses older servers. The tests run
  against 16.13.
- **Connections to the primary**, not to a read replica or a statement-level
  pooler. Only transaction-scoped locks and settings are used and no session
  state, so a transaction-level pooler fits the design, but none has been
  tested.
- **`synchronous_commit` on** (the default), and a synchronous standby if
  history must survive a failover ([Operating it](#operating-it)).
- **Privileges.** `migrate()` creates tables and indexes in the schema.
  `process` and `prune` need SELECT, INSERT, UPDATE and DELETE on the three
  tables.

The isolation level is not yours to configure: the store sets READ COMMITTED in
every `BEGIN`.

### Guarantees

1. **Append and decide are one transaction.** A verdict is computed over
   exactly the history that the same transaction commits the event into. If
   anything fails, the transaction rolls back and the caller gets a refusal.
2. **`allowed: true` is returned only after the database confirmed COMMIT.**
3. **Decisions on one key are serialized** across connections, pools and
   processes. Different keys do not wait for each other.
4. **The database stamps events.** The event's own `ts` is ignored. A key's
   timestamps never decrease, and events with equal timestamps are ordered by
   `seq`.
5. **Retention follows `max_horizon`.** An expired event is never in a
   decision's window, whether or not it has been deleted yet.
6. **Events are stored exactly**: integers beyond 2^53, strings with NUL or
   lone surrogates, field order, entities with attributes, parents and tags.
7. **A store is bound to one event schema and partition definition**, and every
   transaction refuses an engine with another.
8. **Hash collisions cannot mix histories.** Two keys with the same lock hash
   wait for each other; their events stay apart.
9. **Providers are asked inside the transaction**, each for at most its time
   budget.
10. **A retry with the same idempotency key records and decides nothing.**
11. **A key's history and one event are bounded in bytes**, by the same count
    as in memory, and the window query enforces the bound in the database.
12. **A gap is recorded even though the event is not**, and every engine on the
    store honors it.

### The transaction

One `process` call is one transaction. An event that is too large or cannot be
encoded is refused before a connection is used.

| Step | What happens | When |
|---|---|---|
| 1 | `BEGIN ISOLATION LEVEL READ COMMITTED` | always |
| 2 | set `lock_timeout` for this transaction | with `lockTimeoutMs` |
| 3 | `pg_advisory_xact_lock` on the key's hash, held to the end | always |
| 4 | write the gap this process has pending for the key, and a pending store-wide one | only when there is one |
| 5 | look the idempotency key up; if its event exists, that is the answer | with an idempotency key |
| 6 | stamp: advance the key's clock and sequence, add to its counters, give its events a new generation, and read its gap, limits and the store's binding | always |
| 7 | delete the key's events older than the horizon, and clear its gap if the clock has passed it | with `max_horizon` |
| 8 | read the window, unless the [cache](#window-cache) holds a current copy | decision kinds |
| 9 | decide, in this process, asking providers as needed | decision kinds |
| 10 | insert the event with its size, decision and idempotency key | always |
| 11 | `COMMIT`; the result is returned only on a `COMMIT` tag | always |

A full key rolls back after step 7. Without `lockTimeoutMs` this is six or seven
round trips for a decision and five or six for a history-only event, the higher
number with `max_horizon`. `lockTimeoutMs` and an idempotency key each add one,
and a window from the cache saves one.

### Locking

The advisory lock id is 64 bits of SHA-256 over the store's name
(`schema.prefix`) and the key, so two stores in one database do not wait for
each other. If your application takes 64-bit advisory locks too, a chance equal
id makes the two wait for each other and does nothing else.

The argument that a decision sees every earlier event of its key:

- Every transaction that writes a key's rows first takes its exclusive lock,
  and Postgres makes a transaction's changes visible before it releases that
  transaction's locks.
- In READ COMMITTED each statement takes a new snapshot when it starts. The
  lock is a statement of its own and nothing is read in it, so every statement
  after it sees all that earlier holders committed.
- In REPEATABLE READ or SERIALIZABLE the snapshot would be taken by the
  statement that waits for the lock, and a waiter would decide over history
  from before it waited. That is why the store never inherits the level.

Rows are found by the full key text as well as by its hash. Each transaction
takes the key's lock before the key's row, and the store-wide row's lock after
a key's, so these transactions cannot deadlock with each other.

### Clock

An event is stamped with the later of the key's last stamp and the database's
wall clock in whole seconds, read after the key's lock was obtained. Windows
are compared in whole seconds, and `seq` orders the events of one second.

- **The clock steps backwards** (an NTP correction, a failover): the key's time
  stands still until the clock catches up. Events can stay inside a window
  longer than they should, by at most the size of the step.
- **The clock steps forwards and comes back**: keys stamped meanwhile keep the
  later time, and stand still until real time reaches it. Windows on them do
  not move, so a `forbid` keeps firing and a rate limit keeps counting, and a
  `permit` that needs something recent keeps being satisfied by what was recent
  then. Their outcomes carry `clockAheadSeconds`, and `onClockSkew` is called
  past the tolerance. Alert on it.
- **While the clock is ahead, nothing can tell.** Events recorded and `prune()`
  run then take the wrong time at face value, and history expires early.

### Retention and pruning

With `max_horizon` H, a decision stamped T is given the events with
`ts >= T - H`, and each write to a key first deletes what is older. Without
`max_horizon` nothing is ever deleted and `historyLimit` is what stops a key
from growing.

`engine.prune()` does the same for keys nobody writes to. Run it on a timer; one
replica is enough and several are safe. It handles each key in a short
transaction of its own, moves that key's clock up to the database clock,
deletes what has expired and clears gaps the clock has passed. It resolves with
`{ events, keys, gaps, gapOnlyKeys }`. Without `max_horizon` it only counts
gaps. `prune({ batch })` sets how many keys it looks up at a time (default 500).

`prune({ dropEmptyKeys: true })` also deletes the bookkeeping row of a key with
no events and no open gap. That row remembers the key's last stamp, so leave
the option off if stamps must be monotonic per key for all time. Without it the
keys table only grows, by one small row per key ever seen.

There is no bound on the store as a whole. Total size is yours to manage with
`max_horizon` and `prune()`.

### Idempotent retries

```ts
const outcome = await engine.process(event, { idempotencyKey: requestId });
if (outcome.commitUnknown) {
  // The commit may or may not have happened. Ask again with the same key and the same event.
  const again = await engine.process(event, { idempotencyKey: requestId });
}
```

An idempotency key names one event of one partition key: 1 to 128 printable
ASCII characters. **Your own trusted code must choose it** (a request id the
gateway assigns), never the party being authorized: whoever can choose it can
ask for an earlier allow of the same event again without a new decision.

If the partition key's history already holds an event recorded under it, the
call records nothing, asks no provider and decides nothing. It returns the
stored `ts` and `seq` with `replayed: true`:

- A history-only event and a denied request replay as they were recorded.
- An allow is repeated only if all of these hold. Otherwise the answer is a
  deny with `code: 'stale-replay'` that says which failed, and nothing is
  decided again.
  - It was decided under the same policies, schemas, macros, `onPolicyError`,
    `onHistoryGap`, `stepBudget` and providers. For providers that means the
    declarations, the names implemented, `evaluation`, `timeoutMs` and
    [`version`](providers.md#versions-and-replays).
  - It is at most `maxReplayAgeSeconds` old on the database clock, and not
    stamped ahead of it.
  - The key has no open gap (under `onHistoryGap: 'deny'`).

If the stored event differs from the one presented in anything but its
timestamp, the call is refused. If nothing is stored, the call proceeds as
usual; a call that was refused or rolled back leaves nothing to replay.

Before relying on it, know that:

- A replayed allow is the first call's grant returned again, and can be one a
  fresh decision would no longer give. Use a key once per logical request.
- After a deploy that changes policies, retries of earlier allows are denied
  until the caller makes the request anew. So are retries that reach a replica
  running another policy set.
- The idempotency key is remembered as long as its event is kept: until it has
  expired and been deleted, or for ever without `max_horizon`.
- A replay is a transaction too, and can itself end in `commitUnknown`.

### Providers hold the key

[Information providers](providers.md) are asked in step 9, with the key locked
and the transaction open. Asking them earlier would decide over a history that
may have changed since; asking them after the commit would make "record and
decide" two transactions. What follows:

- **Every other decision on that key, in every process, waits** for the
  provider's answer or its time budget. One decision is bounded by the provider
  time budget times the depth of its longest method chain. Set
  `providers.timeoutMs` to what you can afford a key to wait, and
  `lockTimeoutMs` so that callers behind it are denied instead of piling up.
- **A connection is held too**, `idle in transaction`. Keep
  `idle_in_transaction_session_timeout` above the provider time budgets. If the
  server ends the session first, nothing is recorded and the request is denied.
- **A provider that fails, rejects or times out denies the request, and the
  denied request is recorded**, as in memory.

Providers are not asked for a history-only event, a nonconforming event, a key
with an open gap or a replay.

### Gaps in the Postgres store

[History gaps](#history-gaps) says what a gap is. Here it lives in the key's
row, survives restarts and is honored by every engine on the store.

- **Opening.** The refused event's transaction is over by then, so the gap is
  written by a short transaction of its own under the key's lock. It waits for
  that lock up to `gapLockTimeoutMs`, longer than a decision does, because
  losing the record of a loss is worse than waiting.
- **`commitUnknown` on a history-only event opens a gap.** The event may in
  fact be there; the gap says it may not be.
- **Listing.** `gaps({ limit })` returns at most `limit` gaps (default 1,000)
  and leaves out those the clock has passed. `pendingGaps()` lists what this
  engine has not been able to write.
- **Clearing many.** `acknowledgeGaps()` clears the gaps of all idle keys in
  one statement and then those of busy keys one by one, along with what this
  engine has pending. It took about 11 seconds for 715,000 gaps, so the pool's
  `statement_timeout` and `query_timeout` must allow for that; if one strikes
  during the statement, nothing is cleared. It rejects if a busy key cannot be
  locked in time, with the others cleared. Losses that arrive while it runs keep
  their gap, and another engine's pending gaps are that engine's own, so look at
  `gaps()` afterwards.
- **A gap's `count` can be too high, never too low**, when it was written after
  being pending.

### A gap that cannot be written

Writing a gap needs what the lost event's transaction may just have failed to
get: a connection, and the key's lock. When it fails, the outcome carries
`gapError: { key, cause, error, pending: true }`, and the engine that lost the
event does not let go of it:

- **It keeps the gap in memory and denies the key.** Every later call for the
  key writes the pending gap first, inside its own transaction, before it reads
  or decides anything.
- **It retries in the background**, one attempt at each pending gap, then a
  wait that doubles from 200 ms to 30 seconds. The timer does not keep the
  process alive.
- **It is bounded.** Past `maxPendingGaps` keys the loss becomes the pending
  [store-wide gap](#the-store-wide-gap). This engine then denies every key, and
  every engine does once it is written.
- **`await engine.close()`** stops the retry, tries once more, and resolves with
  the gaps still pending. Afterwards every call is refused. A history event
  handed to a closed engine gets one attempt at writing its gap, and if that
  fails its `gapError` has no `pending`: nothing is denying on its account.

Until a pending gap is written, it exists in one process. **Another engine on
the same store does not know of it, and decides on that key over history that
lacks the event without being denied.** If the engine holding it stops first,
the gap is lost: `close()` returns it, and a process that is killed reports
nothing. The refused event's outcome is then the only trace, and only if you
keep it.

If that is not acceptable, route each key's events and decisions through one
engine, so that the engine that loses an event is the one that decides next.

### Window cache

Each process keeps the decoded events of the keys it decided on recently,
together with their indexes, so that a decision on such a key does not read its
history again. Every use is checked against the key's row inside the
transaction, under the key's lock, so engines sharing a store stay correct. A
key's gap, clock and limits are never cached.

| `cache` option | Default | Bounds, over all keys |
|---|---|---|
| `maxEvents` | 200,000 | events held |
| `maxBytes` | 128 MiB | their [size](#what-an-event-is-counted-at); the indexes are not counted |
| `maxKeys` | 5,000 | keys held |

The keys used longest ago are dropped first. The key used last always stays,
whatever its size. `engine.store.cacheStats()` returns
`{ keys, events, bytes, hits, stale, misses, evicted }`. With `cache: false`
every decision reads and rescans its key's window.

**Editing event rows behind the store's back is the one thing the check does
not see.** After any change to the tables by hand, call
`await engine.invalidateCaches()` once, from any engine on the store, or restart
every process. [incremental.md](incremental.md#the-postgres-window-cache) has
the design and what is and is not noticed.

### Schema and upgrades

`migrate()` creates three tables under `schema` and `prefix`. It is idempotent
and safe to run from several processes at once.

```text
dogwood_meta    the schema version, the definition fingerprint, and an epoch for the caches
dogwood_keys    one row per partition key: key text and hash, last_ts, last_seq,
                live and bytes (its events, counted), gap_at, gap_count, gap_cause, gen
dogwood_events  key_id, seq, ts, event, size, decision, idem, policy; primary key (key_id, seq)
```

`event` is a versioned JSON encoding in a `text` column, because `jsonb` cannot
hold `\u0000` and normalizes what it stores; cast it (`event::json`) to look
inside. `decision` is JSON, or NULL for history-only kinds. `policy` is the
hash a replay compares. The row whose key is `*` holds the store-wide gap.

The schema version is 1, and `process` never migrates. On a store that has not
been migrated, has another version, or was created by a development build with
another table layout, every event is refused with the reason. There is no
upgrade from such a development store: use another `prefix`.

**The definition fingerprint.** `migrate()` records a SHA-256 of the event
kinds with their fields, types and pins, `max_horizon`, the partition pins, and
the versions of the encodings and the table layout. Every transaction compares
it and refuses on a mismatch: an engine with different pins would file events
under different keys, and one with a shorter horizon would delete what another
needs. Comments and whitespace in the event schema do not matter.

Policies, the Cedar schema, `max_window` and engine options are not part of it,
so changing them needs no migration. Replicas with different `historyLimit`
values each apply their own, and events recorded under an old action type stay
as they were recorded.

To change the event schema of a store that holds history, start a new store
under another `prefix`. Or, after checking that the stored history still means
the same under the new schema, run
`engine.migrate({ allowDefinitionChange: true })` once. Engines still running
with the old schema are refused from then on.

### Failures

`process` resolves with an outcome whatever goes wrong: `recorded: false` with
a `reason`, and for a decision kind a deny. What `onRefused` and `onClockSkew`
throw is ignored. The operator calls (`migrate`, `prune`, `history`, `gaps`,
`gap`, `acknowledgeGap`, `acknowledgeGaps`, `invalidateCaches`) reject when they
fail. For a history-only event, every refusal here also opens a gap if the event
can be attributed.

| What happened | Caller is told | In the database |
|---|---|---|
| Not an event, nonconforming, over a limit on one event, or a key too long | refusal; no transaction opened | nothing |
| No connection, pool exhausted, query timeout | refusal | nothing |
| Waited longer than `lockTimeoutMs` or `lock_timeout` for the key | refusal | nothing |
| Not migrated, other schema version, other fingerprint | refusal | nothing |
| Key is full | refusal, "history is full" | nothing (rolled back) |
| Local queue is full | refusal, `code: 'queue-full'`; no transaction opened | nothing |
| Open gap on the key or store-wide | deny, `code: 'history-gap'`, `recorded: true` | the event, with the deny |
| This engine has a pending gap for the key | deny, `code: 'history-gap'` | the gap and the event, or nothing if the transaction failed |
| Policy evaluation error, or the step budget (`code: 'step-budget'`) | deny, `recorded: true` | the event, with the deny |
| A provider fails, rejects or times out | deny, `recorded: true` | the event, with the deny |
| A statement fails, or the connection dies before COMMIT | refusal | nothing (rolled back) |
| Idempotency key invalid, or used for a different event | refusal | nothing new |
| Idempotency key already used for this event | the stored outcome, `replayed: true`, or a deny with `code: 'stale-replay'` | nothing new |
| `process` after `close()` | refusal, "the engine is closed" | nothing |
| COMMIT answered with anything but `COMMIT` | refusal, `commitUnknown: true` | nothing |
| **Connection lost while COMMIT was in flight** | refusal, `commitUnknown: true` | **unknown: the event may be there** |

In the last case the server may have committed and the acknowledgement been
lost. The caller is always told no. If the event was committed, history holds a
request that was attempted and not carried out, and its stored `decision` may
say `allowed: true`. To settle it, call `process` again with the same event and
the same [idempotency key](#idempotent-retries). Without one, a retry can
record the event twice.

### Operating it

- **Bound every wait.** Set `lockTimeoutMs`, and on the pool
  `statement_timeout`, `query_timeout` and `connectionTimeoutMillis`. Without
  them one stuck transaction makes every later call on its key wait for ever.
  `idle_in_transaction_session_timeout` bounds a client that dies holding a key;
  keep it above the provider time budgets.
- **Pool size.** A call holds one connection for its whole transaction. With
  `queueLocally` a busy key uses one connection per process, so size the pool
  for the distinct keys being decided at once, plus one for `prune`. Keep the
  sum over replicas below `max_connections`.
- **Hot keys.** Decisions on one key run one at a time everywhere, so one
  transaction's duration is that key's throughput ceiling. An unpinned history
  is one key. If a key must take more load, the schema needs a finer pin.
- **Alerts.** `outcome.gapError`, `storeWideGap`, every refused event that was
  not a request, and `onClockSkew`. Have a procedure for
  [acknowledging gaps](#watching-and-acknowledging-gaps).
- **Durability.** The guarantees are the database's. With
  `synchronous_commit = off`, a crash can lose events whose verdicts were
  already returned. With asynchronous replication a failover can, so a `forbid`
  that depended on them does not fire and a rate limit undercounts. Two
  primaries accepting writes at once break serialization; fence the old one.
- **Clock.** Keep the database server's clock disciplined. It is the one clock
  the store trusts.
- **Memory.** A process holds the cache, the window of each decision in
  progress that is not the cached one (`maxWindowBytes`) and the text of the
  rows being read, which is at most about three times the events' size. The
  defaults fit a 1 GiB heap with a handful of large keys at once. For more,
  lower `maxWindowBytes` or raise the heap.
- **Deploys.** Run `migrate()` before starting engines on a new version.
- **Stopping.** `await engine.close()` and log what it returns.
- **Audit.** `engine.history(engine.keyOf(event))` returns a key's stored events
  and decisions. It takes no lock and applies no size bound.
- **Editing the tables by hand** is at your own risk. Keep `keys.live` and
  `keys.bytes` equal to the number and total `size` of the key's rows, never
  reuse a `seq`, and call `invalidateCaches()` afterwards.

### Limitations

- A decision on a key this process has no current copy of reads and decodes the
  whole window, on the event loop and outside the step budget. For a full key
  that is a long stall; lower the limits for keys that cannot afford it.
- Timestamps are whole seconds, as in the language.
- Retries are idempotent only with an idempotency key, and only while the event
  is retained.
- Whoever can write the tables can write history. Decoding refuses malformed
  rows but does not authenticate them.
- A driver result without a command tag counts as a confirmed COMMIT. `pg`
  always sets one; a stand-in pool must too.
- Not tested: a real failover or network partition, PostgreSQL versions other
  than 16.13, and poolers.

## Writing a store

Pass a synchronous store as `new Engine({ ..., store })`. `Engine` refuses
every event when its store answers with a promise. `AsyncHistoryStore` is the
contract the Postgres store meets; no public engine accepts another
implementation of it.

### The interface

```ts
interface HistoryStore {
  record(request: RecordRequest): RecordResult;
  openGap?(key: string, cause: string, at: number | undefined, retention: Retention): HistoryGap;
  acknowledgeGap?(key: string): HistoryGap | null;
  acknowledgeGaps?(filter?: GapFilter): number;
  gaps?(): HistoryGap[];
  gap?(key: string): HistoryGap | null;
  prune?(now: number, retention: Retention, options?: { dropEmptyKeys?: boolean }): PruneResult;
}

interface RecordRequest<D = DecideFn> {
  key: string;               // canonical partition key of the event
  event: Event;              // has passed the engine's conformance check
  decide: D | null;          // the decision step; null for history-only kinds
  retention: Retention;      // { maxHorizon?, historyLimit, monotonicTime, maxEventBytes?, maxWindowBytes? }
  bytes?: number;            // the event's size, when the caller measured it
  owned?: boolean;           // the event is the store's to keep; otherwise copy it
  indexer?: HistoryIndexer;  // makes the index the engine evaluates from
}
type DecideFn = (window: HistoryWindow, event: Event, gap?: HistoryGap) => Decision;
interface HistoryWindow {
  events: readonly Event[];  // the key's events, oldest first, ending with the one being decided
  start: number;             // index of the oldest live event; earlier entries are dead
  index?: HistoryIndex;      // over exactly the live events
  sizes?: readonly number[]; // the size of each event
}

type RecordResult =
  | { recorded: true; decision?: Decision; ts?: number; seq?: number }
  | { recorded: false; reason: string; nonconforming?: true; storeFull?: true };
```

### The contract of `record`

A store owns the whole "record, then decide" step, because only the store knows
how to make it atomic.

1. Either the event is in history and `decide`, if given, ran over a window that
   ends with that event and holds every earlier live event of the key in order;
   or nothing changed and the result says why.
2. The store enforces `retention` per key. An event older than `maxHorizon`,
   counted back from the one being recorded, is never in a window. A key that
   holds `historyLimit` events or `maxWindowBytes` bytes refuses, as does an
   event over `maxEventBytes`. Nothing is dropped to make room.
3. With `monotonicTime`, an event earlier than the key's last is refused with
   `nonconforming: true`: the event is at fault, not the store. Other refusals
   leave the mark out, and set `storeFull: true` when the store as a whole is
   full.
4. Throwing is a refusal, and the store must then be unchanged.
5. The window is valid only until the store is next written to.
6. **Never act on the `Decision` that `decide` returns.** Under `processAsync`
   it may be a placeholder deny, and the engine reaches the real verdict after
   `record` has returned.

An asynchronous store meets the same contract with promises, serializes calls
for one key across all its clients for the whole of record-then-decide, and is
given a `decide` that resolves with the final verdict.

### Tracking gaps

A store that tracks gaps implements `openGap`, `acknowledgeGap`, `gaps` and
`gap`; keeps a gap where it keeps the key's history, as durable and seen by
every engine on the store; dates and clears it as
[described above](#how-a-gap-is-dated-and-when-it-clears); and passes the key's
open gap as the third argument of `decide` on every decision. Without
`acknowledgeGaps`, the engine clears what `gaps()` lists one by one.

A store without `openGap` need do nothing: the engine keeps the gaps itself, in
memory, and denies on their account. It does the same when `openGap` throws.
The refused event's outcome then has
`gapError: { key, cause, error, held: true }`, and `engine.gaps()`, `gap` and
`acknowledgeGap` cover what the engine holds. Such a gap

- is that engine's alone: other engines on the store are not denying, and it is
  gone when the process ends;
- has no date until the next event recorded on its key, or `prune(now)`;
- is one of at most 10,000 keys, beyond which a loss becomes a
  [store-wide gap](#the-store-wide-gap).

If more than one engine uses your store, or its history outlives a process,
implement the four methods.

### Keeping an index

A store may ignore `indexer`. Decisions then rescan the window, which is always
correct, costs time in proportion to the window and is bounded by the
[step budget](incremental.md#the-step-budget), so large keys can be denied for
budget.

To make decisions independent of the size of a key, keep one index per key and
per `indexer.signature` from `indexer.create()`. Call `index.append(event)` for
every event you append to the key and `index.evict(event)` for every event you
drop from its old end, in order, and pass it as `window.index`. It must cover
exactly the window's live events; the engine denies when it can tell that it
does not.

[testing.md](testing.md#the-postgres-store) describes the tests of both stores.
