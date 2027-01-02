# History stores

A Dogwood decision depends on what happened before it. The history store is
where "before" lives. This page describes the store interface, the two stores
that ship, what each one guarantees, and how to run the Postgres one.

- [Partition keys](#partition-keys)
- [The interface](#the-interface)
- [What the engine does before a store sees an event](#what-the-engine-does-before-a-store-sees-an-event)
- [History gaps](#history-gaps)
  - [What refused events can cost](#what-refused-events-can-cost)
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
  - [Gaps in the Postgres store](#gaps-in-the-postgres-store)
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

It is at most 4,096 characters (`MAX_KEY_LENGTH`). An event whose pinned values
would make a longer one is refused before any store sees it: a request is
denied, a history event is reported (`onRefused`, `outcome.reason`) and leaves
no gap. The bound is on this text, which is what stores and gap lists keep, and
a character outside printable ASCII takes six of it (an emoji twelve): about
677 such characters fit in an id where 4,066 ASCII ones do (with the pin `Ops::Agent`). Counting the
values' own characters instead would treat scripts alike and would let a key be
24 KB of stored text, six times what the lists of gaps are sized for; an id of
more than 600 characters is not one we have seen a use for, so the simpler
bound stands.

Why a refused history event without a gap is not failing open: a gap exists to
deny later decisions on the key that lost the event, and there are none. A
decision is on that key only if its request carries the same pinned values,
the key is computed from those alone, and the same bound refuses the request.
Nothing else can see the loss, since a decision reads its own key's history.

A store indexes events by that key, so a decision reads its own key's events
and nothing else.

## The interface

```ts
import { Engine, MemoryStore, type HistoryStore } from 'dogwood-ts';

interface HistoryStore {
  record(request: RecordRequest): RecordResult;
  // Optional: how a store takes part in gap tracking and in pruning quiet keys.
  openGap?(key: string, cause: string, at: number | undefined, retention: Retention): HistoryGap;
  acknowledgeGap?(key: string): HistoryGap | null;
  acknowledgeGaps?(filter?: GapFilter): number;      // { cause }, { seen } or both; without it, the engine acknowledges what gaps() lists, one by one
  gaps?(): HistoryGap[];
  gap?(key: string): HistoryGap | null;
  prune?(now: number, retention: Retention, options?: { dropEmptyKeys?: boolean }): PruneResult;
}
interface AsyncHistoryStore {                       // a database
  record(request: RecordRequest<AsyncDecideFn>): Promise<RecordResult>;
}

interface RecordRequest<D = DecideFn> {
  key: string;             // canonical partition key of the event
  event: Event;            // the engine's own copy; already passed its conformance check
  decide: D | null;        // the pure decision step; null for history-only kinds
  retention: Retention;    // { maxHorizon?, historyLimit, monotonicTime, maxEventBytes?, maxWindowBytes? }
  bytes?: number;          // the event's estimated size, when the caller measured it
  owned?: boolean;         // the event is the store's to keep without copying
  indexer?: HistoryIndexer; // makes the index the engine's policies can be evaluated from
}
type DecideFn = (window: HistoryWindow, event: Event, gap?: HistoryGap) => Decision;
interface HistoryWindow { events: readonly Event[]; start: number; index?: HistoryIndex; sizes?: readonly number[] }
interface HistoryGap { key: string; cause: string; at?: number; clearsAt?: number; count: number }

type RecordResult =
  | { recorded: true; decision?: Decision; ts?: number; seq?: number }
  | { recorded: false; reason: string; nonconforming?: true; storeFull?: true };
```

A store owns the whole "record, then decide" step, because that step has to be
atomic and only the store knows how to make it so. The contract of `record`:

1. Either the event is in history and, if `decide` was given, it ran over a
   window that ends with that event and holds every earlier live event of the
   key, in order. Or nothing changed and the result says why.
2. `retention` is enforced by the store, per partition key: an event older
   than `maxHorizon` (counted back from the event being recorded on the same
   key) is never in a window; when the key holds `historyLimit` events or
   `maxWindowBytes` bytes the event is refused, and nothing is ever dropped
   to make room; an event larger than `maxEventBytes` is refused; with
   `monotonicTime` an event earlier than the key's last one is refused, and
   that refusal is marked `nonconforming: true`: the event is at fault, not
   the store, and the engine words the deny as it words any decision event
   that does not conform (`nonconforming decision event: timestamp went
   backwards`). A refusal without the mark (a full key, a failure) is
   reported with its reason as it is, and with `storeFull: true` when it is
   the store as a whole that is full, which the engine passes on in the
   outcome. A refused `record` changes nothing: not
   the key's clock, not its counters, and no event is expired by it.
3. Throwing (or rejecting) is a refusal. The engine turns it into
   `recorded: false` and, for a decision kind, a deny with the reason.
4. An asynchronous store serializes calls for one key across all of its
   clients for the whole of record-then-decide.

The engine keeps what does not depend on history: it copies the event, checks
the copy's kind and conformance to the event schema before any store sees it
(an event that does not conform is never recorded), computes the key, and
supplies `decide`, which is a pure function of the window, the loaded
policies and the answers of any information providers, and turns any
evaluation error into a deny. A denied request is still recorded: history
records attempts.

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

**Indexes are optional.** A store may ignore `indexer` and hand `decide` a
window without an `index`: the decision is then reached by rescanning the
window, which is always correct, costs time in proportion to the window, and
is bounded by the step budget (see
[docs/incremental.md](incremental.md#the-step-budget) before doing that on
large keys). A store that wants decisions to be independent of the size of a
key keeps, per key and per `indexer.signature`, one index from
`indexer.create()`, calls `index.append(event)` for every event it appends to
the key and `index.evict(event)` for every event it drops from the front, in
order, and passes it as `window.index`. The index must be over exactly the
window's live events; the engine refuses (denies) when it can tell that it is
not. `MemoryStore` and the Postgres store both do this.

To use your own synchronous store, pass it as `new Engine({ ..., store })`.

**The store author's contract for gaps.** Under the default
`onHistoryGap: 'deny'` a refused history event must deny later decisions on
its key, whatever the store is.

- A store that tracks gaps implements all four of `openGap`,
  `acknowledgeGap`, `gaps` and `gap`, keeps a gap where it keeps the key's
  history (as durable, and seen by every engine on the store), and passes
  the key's open gap as the third argument of `decide` on every decision. It
  dates and clears a gap as [History gaps](#history-gaps) says. `MemoryStore`
  and the Postgres store do this.
- A store with no `openGap` need do nothing: the engine keeps the gaps
  itself, in memory, and denies on their account. So does it when a store's
  `openGap` throws. The outcome of the refused event carries
  `gapError: { key, cause, error, held: true }` in place of `gap`;
  `engine.gaps()`, `engine.gap(key)` and `engine.acknowledgeGap(key)` list
  and clear what the engine holds, after what the store holds. Such a gap
  differs from a stored one in three ways. It has no date until the next
  event is recorded on its key (the engine does not know the key's clock in
  your store, so the lost event's own timestamp alone does not date it), and is
  dated by that event, or by `engine.prune(now)`, no earlier than the lost
  event claimed to be, as an undated gap in `MemoryStore` is; from its date it
  clears as any gap does. It is that engine's alone: another engine on the same store
  is not denying on its account, and it is gone when the process ends. And
  the engine remembers at most 10,000 keys this way: a loss beyond that
  becomes a store-wide gap, which denies every
  key until `engine.prune(now)` has dated it and it has aged out, or
  `acknowledgeGap('*')`.

  If more than one engine uses your store, or its history outlives a
  process, implement the four methods: a gap the engine holds does neither.

## What the engine does before a store sees an event

`process` (of either engine) takes whatever it is handed and never throws or
rejects for it: anything that is not an event is a refusal with a reason.

- **One copy, read once.** Each field of the caller's object is read exactly
  once, as an own data property, into a detached copy that inherits nothing:
  its fields are at fixed places (so reading one costs what it costs on any
  object), and the one object it inherits from is empty, frozen and has no
  prototype, so a field the copy lacks is undefined whatever
  `Object.prototype` holds. The Postgres store decodes into the same kind of
  object.
  Everything after that (the conformance check, the partition key, what is
  stored, what is decided) uses the copy. Changing the object after the call,
  or handing in an object whose properties answer differently each time they
  are read, changes nothing. An accessor property, a non-plain object where
  plain data belongs, and a `ts` that is not a safe integer are refused.
- **Payloads, not tags.** A value is checked for what it holds: a `long`,
  `decimal`, `datetime` or `duration` holds a bigint in the 64-bit range, an
  entity two strings, a set an array, a record a `Map` with string keys, an
  `ip` a width, prefix and address that agree. `{ k: 'long', v: 5 }` is not a
  Long and the event is refused with the reason; it used to compare unequal
  to every Long without a word.
- **The reference's bounds on one event**: at most 100,000 values, 16 Mi
  string characters in all, and 128 levels of nesting (a value that contains
  itself ends there). Then `maxEventBytes` (default 4 MiB), which compares
  the event's size ([What an event is counted at](#what-an-event-is-counted-at)).
  The size is computed here, once, while the copy is made, and handed to the
  store with the event (`RecordRequest.bytes`): both stores compare that
  number, so they refuse the same events.
- **No string of the copy is a slice of the caller's text.** V8 cuts a field
  out of a long string (a parsed trace line, say) as a reference into it,
  which keeps the whole line in memory for as long as the field lives. Every
  string of 13 characters or more is therefore copied out when the event is
  copied, so that what the store holds is what was counted.
- **Options are read once**, as own properties, into an object without a
  prototype, when the engine is constructed. Nothing put on
  `Object.prototype`, before or after, is taken for an option, and changing
  the options object afterwards changes nothing.
- **No read is answered by a prototype.** That holds for the engine's own
  objects as well as the caller's (security review G-30: a scope with no
  constraint had no `target` of its own, and `Object.prototype.target`
  supplied one). The rules are at the top of `src/own.ts`: an object the
  engine builds has every member of its type (`x: T | undefined`, never
  `x?: T`), so the compiler refuses a literal that leaves one out; the one
  kind of object that may lack a member, a stored event (with or without a
  `principal`) and its entities (with or without `tags`), is an instance of
  a class whose prototype has no prototype and is frozen (`bare`), so the
  member it lacks is undefined whatever `Object.prototype` holds; anything a
  caller hands in (options, events, what a store returns, provider
  implementations) is read with `own`, or copied once into an object without
  a prototype; membership is `hasOwn`, never `in`; a key that comes from a
  policy, a schema or a trace is looked up with `own` too, so a field or a
  unit named `constructor` is a name like any other. Two checks hold it
  there. `test/own-reads.test.ts` runs the type checker over every property
  read in `src/` and fails on an optional member, a member that one
  alternative of a union lacks, an index signature or a computed key read
  directly. `test/pollution.test.ts` makes every property name the source
  mentions an accessor on `Object.prototype` and requires that no line of
  `src/` ever calls one, then sets each name to a spread of values on
  `Object.prototype` and `Array.prototype` and requires identical outcomes
  over corpus, fixture and generated cases, with engines built before and
  after; `test/postgres/security-round2.pgtest.ts` runs the probe through
  the Postgres store. What this does not cover: a prototype member that is
  an accessor or not writable (that breaks JavaScript itself, not a read of
  ours); an array index past 40 (reads past the end of an array are checked
  for indexes -1 to 40 on the cases replayed, not by type); the rows a
  database driver returns, which are the driver's objects and are read by
  the column names each statement selects; and the driver, whose own reads
  are its own.

Text in a trace that claims to be a decimal or an extension value but is not
one Cedar accepts (`1.50000`, `ip("999.0.0.1")`) is kept by the trace reader,
as the reference keeps it. In a logged field it makes the event nonconforming
(refused, not recorded). In the request context or in supplied entity data
the event is recorded and the decision on it fails closed, so a later
decision sees the attempt. Both stores keep such text exactly.

## History gaps

A history-only event (a `response`, an `error`) that is refused leaves later
decisions without a fact they may depend on. With `onHistoryGap: 'deny'`,
the default, the engine records that: a **gap** on the event's partition key.
README.md ("History gaps") has the behaviour from a caller's side; this is
the store's side of it.

**What opens one.** A refused history-only event, whatever the reason
(nonconforming, stamped behind the key's clock, key or store full, too
large, a store that threw, a commit whose outcome is unknown), provided the
event can be attributed. There are two cases.

- *The event schema has partition pins.* The event is attributed when every
  partition pin is logged, can be read, and equals the request side, which can
  be read too. The key is derived from those values alone, so an event that is
  malformed, oversized, undeclared or unreadable anywhere else is still
  attributed (security review G-46). They are read as everything at the
  boundary is: own data properties only, no accessor run, nothing inherited,
  and no value longer than a key can be. An event that cannot be attributed
  (a pin, or what it mirrors, is missing, cannot be read or is not a
  well-formed value, or the two differ) opens nothing, under either setting:
  it does not say whose history it belongs to, and believing it would let
  anyone lock anyone's key. So does one whose key would be too long
  ([Partition keys](#partition-keys)).
- *The event schema has no partition pins.* All history is the one key `[]`,
  and nothing needs attributing. Every refused event opens the gap on `[]`,
  unless it is known to be a decision event: an event that cannot be read at
  all, one of an undeclared kind or action, a malformed history event.

A refused event whose kind is known to be a decision kind opens nothing in
either case: it is already denied. One whose kind is unknown or cannot be read
is denied and opens a gap: it may have been a request, and it may have been a
fact. A host that misspells a kind therefore locks the keys it does it on,
which shows at once; the alternative is a fact lost under a misspelt kind and
a later allow.

**Where it lives.** With the key, in the store: the in-memory store's per-key
state, or the key's row in Postgres. It has the history's lifetime and every
engine on the store sees it.

**What it holds.** `cause`: why the latest event was refused, cut to 200
characters (`MAX_GAP_CAUSE_LENGTH`). `count`: how many since the gap opened.
`at`: a time no earlier than any of the lost events could have been recorded
at. `clearsAt = at + max_horizon + 1`, when the event schema declares
`max_horizon` and the gap has a time.

**How it is dated.** The safe direction is late: a gap that is dated too
early clears while the fact it stands for could still be inside a window.
In memory:

- a lost event whose own timestamp is a safe integer, not behind the key's
  clock and not more than `max_horizon` ahead of it, dates the gap at that
  timestamp (had it been recorded, that is where it would be);
- any other lost event (stamped behind the key's clock, further ahead, or with
  no usable timestamp; any at all on a key with no clock) says nothing reliable
  about when it happened, and the key's clock is only the time of the key's
  last event, which may be long ago. The gap then has **no time** (`at` and
  `clearsAt` are absent) and does not clear by itself. The next event recorded
  on the key gives it one, and so does `prune(now)`: that time, or the latest
  time a lost event claimed if that is later, but at most `max_horizon` later;
- a gap's time only ever moves later: a further loss can move it forward or
  take it away, never back;
- the store-wide gap has no time until `prune(now)`: there is no one clock to
  hold a timestamp against.

So a gap is over at the latest two horizons after the clock that dated it,
whatever the lost event was stamped. (A lost event stamped 2^52 used to date
its gap there, which no clock reaches.) A *recorded* event stamped far ahead is
another matter: it is accepted, the key's clock goes there, and every earlier
event on the key is refused from then on. That needs an event that conforms, on
the writer's own key, and the reference's live authorizer does the same to all
keys at once. Whoever stamps events must be trusted to stamp them.

In Postgres the database clock is always there: a gap is dated, when it is
written, at the later of the database clock and the key's clock. A gap that
is written late (see below) is dated late.

**It takes room, and the room is bounded.** In memory a gap is charged
against the store's `maxBytes` like an event: the key it is on (520 bytes and
the key's text) and the reason. When a gap is for a key the store does not
hold and there is no room for another key, the gap is not dropped: the store
opens its one **store-wide gap** (`key: '*'`, `storeWide: true`,
`STORE_WIDE`), which costs nothing more however many events it stands for. It
bears on every key the store did not hold when it opened, and on every key
created since (a key the store held then would have got the gap itself).
In Postgres a gap is a row of the `keys` table and the database is the bound;
the store-wide gap there is the row with the key `*`, it bears on every key,
and it is how a gap that no engine could file under its key is kept
([A gap that cannot be written](#a-gap-that-cannot-be-written)).

**What it does.** The store passes the key's open gap to `decide`, and the
engine returns the gap denial (`code: 'history-gap'`) without evaluating a
policy or asking a provider. The denied request is recorded as usual.

**When it clears.** When an event is recorded on the key with a timestamp at
or past `clearsAt` (that event is decided without the gap), when `prune`
finds the key's clock at or past it, or when `acknowledgeGap(key)` is called.
The boundary is eviction's: an event stamped `at` is still inside a window at
`at + max_horizon` and is gone one second later, and so is the gap. Without
`max_horizon` only `acknowledgeGap` clears it. `prune(now)` is what removes
the gaps of keys nothing is written to: it dates the undated ones at `now`,
clears the ones `now` is past, and with `dropEmptyKeys` forgets the keys that
held nothing else, giving their bytes back. The store-wide gap clears the
same two ways: `prune` once it has aged out, or `acknowledgeGap('*')`.
`acknowledgeGaps()` clears every gap at once, the store-wide one included. A
key that never recorded an event and whose gap is acknowledged, by either
call, is forgotten with it. (One whose gap ages out keeps its clock until
`dropEmptyKeys`, as a key whose events expire does: an event from before that
time must not be decided as if nothing had been lost.)

**When the store cannot record the gap.** The outcome carries
`gapError: { key, cause, error }` instead of `gap`, and `onRefused` is told
so in words. In both cases below the engine that lost the event keeps the gap
in memory and denies on its account, and no other engine on the store does.

- A store that has no `openGap`, or whose `openGap` throws (a caller's own
  store): `gapError.held` is `true`. The gap stays in that engine, listed by
  `engine.gaps()` and cleared by `engine.acknowledgeGap(key)`, and is gone
  when the process ends ([the store author's contract](#the-interface)).
  Alert on it.
- The Postgres store, when the gap's transaction fails (no connection, the
  key's lock not had in time): `gapError.pending` is `true`. The engine keeps
  the gap and denies the key itself until it has written it
  ([A gap that cannot be written](#a-gap-that-cannot-be-written)). Alert on
  it all the same: other engines on the store do not know yet.

**Operating it.**

1. Watch `onRefused`. Every refused event arrives there with its reason and
   its outcome (`outcome.gap`, or `outcome.gapError`).
2. `engine.gaps()` lists open gaps; `engine.gap(engine.keyOf(event))` asks
   about one key.
3. Decide what the lost event was. If it can be corrected and replayed in
   order, do that. Then `engine.acknowledgeGap(key)`, which returns what it
   cleared. Acknowledging without replaying is a statement that decisions on
   that key may be made without the event. It is an operator's action, not
   something to call from the request path. Hand it the gap you looked at,
   `engine.acknowledgeGap(key, gap)`: if another event has been lost on the
   key since, nothing is cleared, the gap goes on denying and the call
   answers null (security review G-39). Without it the call clears whatever
   the key has when it runs, a loss nobody has seen included. A gap is the
   one you saw when its `count` and `cause` are the same, and its `at` if it
   had one; a gap cleared and opened again with all of them the same is not
   told apart.
4. Or wait: with `max_horizon` the key unlocks by itself once the lost event
   would have expired.
5. When there are too many to look at one by one, `engine.acknowledgeGaps()`
   clears them all and returns how many, and `engine.acknowledgeGaps({ cause })`
   those whose latest cause begins with a text (the misconfigured tool whose
   output was refused, say). `engine.acknowledgeGaps({ seen: gaps })` clears
   those of a list from `gaps()` that are still what was listed, and no
   other: list, look (or log), then acknowledge that. All that was said of
   `acknowledgeGap` holds for every gap it clears. A filter with neither is an
   error, so that a slip does not read as "every gap".
6. Alert on the first outcome with `storeWideGap` or `storeFull`, and on
   `gapOnlyKeys` in what `prune` returns. They say that keys which lost
   nothing are being denied, or soon will be.

The cost is availability: whatever gets a history event refused for a key
(tool output that does not match the schema is the common one) locks that key
until then. `onHistoryGap: 'report'` turns all of this off: no gap is opened
and an existing one is not honoured by that engine.

### What refused events can cost

Denying on a gap means that someone who can get history events refused can get
decisions denied. How many events that takes, and who is then denied, depends
on the setup. Measured on Node 22.19 with the defaults (times are this
machine's, for one process doing nothing else):

| Setup | Refused history events it takes | Who is denied | How it is recovered |
|---|---|---|---|
| Pins, any store | 1 | Decisions on that one key | `acknowledgeGap(key)`; or by itself, at most two `max_horizon`s after the gap is dated |
| No pins | 1, of any kind that is not known to be a request (`process(null)` too) | Everyone: there is one key | The same, for the key `[]` |
| Pins, `MemoryStore` | 699,151 on distinct keys with short ids (8 s); 60,513 with ids of the greatest length (3 s) | Everyone: the store is full of keys that hold a gap (`storeFull`), and the last of those events opened the store-wide gap | `acknowledgeGaps()` (0.4 s); or, with `max_horizon`, `prune(now, { dropEmptyKeys: true })` (0.6 s) a horizon after a first `prune`: these keys have no clock, so that first call is what dates their gaps. `acknowledgeGap('*')` alone does not help |
| Pins, a store without gap methods | 10,001 on distinct keys (0.3 s) | Every key on that engine (`storeWideGap`) | `acknowledgeGaps()` or `acknowledgeGap('*')`; or, with `max_horizon`, `prune(now)` twice, a horizon apart |
| Pins, Postgres, reachable | No number: 20,000 left 20,000 rows and no store-wide gap | Decisions on those keys | `acknowledgeGaps()`: about 11 s for 715,000 gaps; `prune()` with `max_horizon` |
| Pins, Postgres, unreachable | 10,001 on distinct keys through one engine (0.5 s) | While it is unreachable, everyone anyway. Afterwards every key on every engine (`storeWideGap`) | `acknowledgeGaps()` on that engine, which clears what it still holds too; or as above |

To use many keys someone has to get history events refused *as* many
principals: with pins, an event is attributed only when it names the principal
of its own request. Who can do that is a matter of the host, which builds the
events; an agent that only chooses a tool's output can lock its own key.

The bounds are where they are for memory. 10,000 held or pending keys are at
most 40 MB of key text, and the byte budget for gaps is the store's own. A
larger bound costs memory and makes the last step rarer; past any bound the
choice is to deny everyone or to forget a loss, and the engine denies.

**An outage of the database does this without anybody meaning to.** With more
than `maxPendingGaps` keys losing events while it lasts, the losses past that
become the store-wide gap, and everyone is denied when it is back. That gap
stands for real losses: acknowledging `*` gives them up, and decisions on
those keys are then made without them. Each of those events said its key when
it was refused (`outcome.lostKey`, also in `onRefused`), which is the only
record of it. So log `lostKey`, and before acknowledging `*` replay those
events or settle that they do not matter; pass the gap you saw, so that a loss
added since keeps it open. Raise `maxPendingGaps` if that many keys are
written to in the longest outage you plan for (about 9 KB of memory a key at
the most).

`process(null)` opens the gap when there are no pins, like any other event that
cannot be read. The engine cannot tell a host's bug on the way to recording a
response from a call that meant nothing, the caller is the host and not the
party being authorized, and any malformed response does the same already, so
an exception for it would protect nobody.

## The in-memory store

`MemoryStore` is the default. Everything is in this process's memory: nothing
is shared with another process and nothing survives a restart.

- **Indexing.** One log per partition key. A decision is given its key's log
  in place (no copy, no filtering of other keys' events).
- **Time is per key.** With `monotonicTime` an event may not be earlier than
  the last event recorded under *its own* key. Keys do not see each other's
  events, so there is nothing for an order between keys to mean, and one key
  stamped ahead (by mistake or on purpose) cannot make another key's events
  look late. The reference's live authorizer has one clock for the whole
  instance (`dogwood-ops/src/live.rs`: "one instance is one ordered history")
  and refuses an event behind it; its `replay` checks no order at all. This
  store is between the two: as strict as `live.rs` within a key, and
  indifferent across keys.
- **`max_horizon` eviction is per key, on write, and costs O(evicted).** When
  an event is recorded, its key's events older than the horizon (counted back
  from it) are dropped from the head of that key's log. Dead prefixes are
  trimmed when they reach half of an array, which keeps it amortized constant
  per evicted event. Nothing touches a key that is not being written to: its
  expired events are never visible to a decision (a decision on the key is a
  write to it) but they stay in memory until `engine.prune(now)` is called.
  `prune(now, { dropEmptyKeys: true })` also forgets keys with no events and
  no open gap, and their clocks with them. With `monotonicTime: false`
  nothing is evicted.
- **`historyLimit` and `maxWindowBytes` are per key** (defaults 100,000
  events and 64 MiB), counted after eviction. At either, the key's new events
  are refused ("history is full") and its requests denied; other keys are not
  affected. One principal cannot fill the store for the others.
- **The store as a whole is capped too**: `new MemoryStore({ maxEvents,
  maxBytes })`, defaults 1,000,000 events and 512 MiB. `maxBytes` counts
  everything the store holds: each event at its size, 48 bytes for the slot
  it sits in, each key (520 bytes and its text), each gap's reason, and each
  index at what the index says it holds (`HistoryIndex.bytes`; an index that
  does not fit is built for the decision that needs it and not kept).
  `store.byteSize` is that count and `store.keysHeld` the number of keys.
  These are a guard on the process's memory, and they are shared: many keys
  together can reach them, and then every key's new events are refused until
  something expires or is pruned. Size them for your traffic, declare
  `max_horizon`, and run `prune`.
- **Nothing is forgotten to make room**, and a refused event changes nothing:
  expiry is applied only when the event that triggers it is accepted.
- **Gaps** are per-key state, counted like the rest
  ([History gaps](#history-gaps)). They are gone after a restart, like
  everything else here.
- **The store keeps the engine's copy** of each event (see above); handed an
  event directly, without `owned`, it makes its own deep copy.
- **What it hands out is a copy.** `store.events(key)` returns deep copies of
  the key's live events, so changing one changes nothing in the store or in
  its indexes. (Freezing the stored events would not do: a frozen `Map` can
  still be written to.) `engine.plan()` and `engine.gaps()` return fresh
  objects too. The window a store passes to `decide` is the store's own, in
  place, and is the engine's to read, not a caller's.

### What an event is counted at

One number, used by both stores for `maxEventBytes` and `maxWindowBytes`, by
the in-memory store for `maxBytes`, and by the Postgres window cache:
`estimateBytes(event)`, an upper estimate of what the stored copy of the
event holds in V8's heap.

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

Text is counted at two bytes a character because JavaScript cannot see
whether V8 holds a string at one byte a character or two. That is the whole
of the overestimate: measured with `--expose-gc` over 27 shapes of event,
counted bytes over heap bytes run from 1.00 (non-Latin text, numbers, empty
records) to 2.00 (long ASCII text), and a small request of a few fields is
counted at 1.4 times its heap. Over 19 shapes of store (many keys, indexes,
gaps, eviction) a store's count runs from 1.00 to 1.53 times its heap on
Node 22.19 (to 1.57 on 24.24 and 1.67 on 26.15, whose V8 holds the same
store in less; on 26.15 one store, the one that evicts under `max_horizon`,
measures either 1.40 or 1.95, from one run to the next). No shape is counted
at less than it holds, on any of the three. `test/heap-accounting.test.ts`
makes those measurements on every run and fails if any shape is counted at
less than its heap (beyond 5% for the noise of measuring) or at more than
2.25 times it (2.5 for a store, and for an event read back from Postgres,
whose strings V8 holds more compactly than the boundary's copies).

**What the defaults fit in.** A store filled to its default limits (`maxBytes`
512 MiB) was measured under `node --max-old-space-size=1024`, filled five ways
until it refused: large records, small requests over 5,000 keys, the same with
an index per key, one event per key, and keys that hold only a gap. The heap
in use at the end was between 348 and 544 MB on Node 22.19 (331 to 519 MiB;
336 to 524 on 24.24 and 335 to 523 on 26.15), and the most heap the process
held at any moment while it filled, garbage and young generation included, was
at most 574 MiB on 22.19, 647 on 24.24 and 600 on 26.15 over the runs made. So
the defaults fit a 1 GiB heap with room for the decision in progress (a window
is read in place, not copied). The test asserts those two figures (600 MiB in
use, and under 1 GiB held), not `heap_size_limit`, which under the same flag
is 1,072 MiB on Node 22.19, 1,216 on 24.24 and 1,120 on 26.15. The defaults
are sized for a 1 GiB heap, not for Node's default heap, which depends on the
machine and can be smaller. To hold more, raise `maxBytes` and the heap
together and keep `maxBytes` at half the heap or less: `node
--max-old-space-size=4096` with `new MemoryStore({ maxBytes: 2 * 2 ** 30,
maxEvents: 4_000_000 })`. The stored text of an event in Postgres is a
different quantity and is not what any limit compares; for ASCII text it is
about half the size, and it is never more than about three times it (a
character that needs a `\uXXXX` escape is six bytes of stored text and two of
size).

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
  key's history as it stood when the event was appended. Decisions waiting on
  one key share a single copy of that key's events: each reads it up to its
  own event and no further, so later appends, eviction and compaction do not
  change what it sees. The decision is made on the engine's copy of the
  event, so changing the event object after the call changes nothing.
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

The waiting room is bounded. At most `maxPendingPerKey` decisions (default
1,000) wait on one key and `maxPending` (default 10,000) in all. A
`processAsync` call beyond either is still recorded (it is an attempt) and is
denied at once, with `code: 'queue-full'`, instead of joining the queue. The
decisions waiting on a key hold one shared copy of its events (references,
not copies of the events), released when the last of them is decided, so
memory grows with the key's history plus the number waiting, not with their
product. The store goes on without them: an event that has expired is no longer
in the store or in its `maxBytes`, and stays in memory while a decision waits
on it. So the events waiting decisions hold have a bound of their own,
`maxPendingBytes` (default 256 MiB, by the same measure, over all keys; an
event the store still has counts in both). A request past it is recorded and
denied like one past the other two. One window may always wait, when nothing
else does, whatever its size.

A decision that waits for a provider is decided on history as of its own
event. An event recorded on the key while it waits (a revocation, say) does
not affect it; it affects the decisions after it.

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

const outcome = await engine.process(event); // resolves with a refusal, whatever goes wrong
if (!outcome.recorded) log(outcome.reason, outcome.gap ?? outcome.gapError);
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
([Idempotent retries](#idempotent-retries)), `clockAheadSeconds` when the
key's clock is ahead of the database's ([Timestamps](#timestamps)), and
`commitUnknown: true` in the one case described
[below](#failures-what-the-caller-is-told-and-what-the-database-holds).
The event is copied when `process` is called, before anything is awaited:
what the call checked is what is stored and decided, whatever the caller does
with its object while the call waits for its key.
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
   engine with a different one is refused, by `migrate`, `process`, `prune`
   and the gap methods. The binding is read with the key's lock held.
8. **Hash collisions cannot mix histories.** Two keys with the same lock hash
   wait for each other; their events stay apart.
9. **Information providers are asked inside the transaction, under the key's
   lock**, each for at most its time budget. A provider that fails or runs out
   of time denies the request, and the denied request is recorded, as the
   in-memory engine records it. A connection lost while a provider is awaited
   is a refusal with nothing recorded.
10. **A retry with the same idempotency key records and decides nothing**: it
    returns what the first call committed, except that a stored allow is
    repeated only under the same policies, within the replay age, and on a key
    with no open gap. The same key with a different event is refused.
11. **A key's history and one event are bounded in bytes**, in the unit the
    in-memory store uses (an event's size, computed once and stored with its
    row), and the bound on what a decision loads is enforced by the window
    query, in the database.
12. **A gap is recorded even though the event is not**, in a transaction of
    its own under the key's lock, and every engine on the store denies the
    key while it is open. A gap that cannot be written is kept by the engine
    that lost the event, which denies the key and writes the gap ahead of
    anything else it does on the key.

### The transaction

`PostgresStore.record`, with the statements it sends:

| Step | Statement | Notes |
|---|---|---|
| 0 | none | Compare the event's size (`RecordRequest.bytes`, the engine's count; computed here if the store is called directly) with `maxEventBytes`, then encode the event. One that is too large, or cannot be stored exactly, is refused before any connection is used. |
| 1 | `BEGIN ISOLATION LEVEL READ COMMITTED` | |
| 2 | `SELECT set_config('lock_timeout', $1, true)` | Only with `lockTimeoutMs`. |
| 3 | `SELECT pg_advisory_xact_lock($1)` | The key lock, held to the end of the transaction. It reads nothing else: a statement sees the database as it was when the statement started, which is before it waited. |
| 3p | `UPDATE keys SET gap_at = GREATEST(gap_at, last_ts, <db clock>), gap_count = gap_count + $n, gap_cause = $c WHERE key_hash = $1 AND key = $2` (or the `INSERT` for a key with no row) | Only when this process holds a pending gap for the key, which is rare ([A gap that cannot be written](#a-gap-that-cannot-be-written)): the gap is written before anything is read or decided, and commits with this transaction. The pending store-wide gap is written the same way, to the row `*`, under that row's own advisory lock. |
| 3a | `SELECT <binding>, <db clock>, k.last_ts, k.gap_at, <store-wide gap>, e.seq, e.ts, e.event, e.decision, e.policy FROM keys k LEFT JOIN events e ... WHERE k.key_hash = $1 AND k.key = $2 AND e.idem = $3` | Only with an idempotency key. If the row exists the transaction ends here: its contents are the answer, or a refusal if the stored event is another one, or a deny if it is an allow that may not be repeated. |
| 4 | `UPDATE keys SET last_ts = GREATEST(last_ts, <db clock>), last_seq = last_seq + 1, live = live + 1, bytes = bytes + $3, gen = gen_random_uuid() WHERE key_hash = $1 AND key = $2 RETURNING ..., gap_at, gap_count, gap_cause, <db clock>, <binding>, <store-wide gap>, gen, <the gen it had>, <epoch>` and, for a key seen for the first time, `INSERT INTO keys ... RETURNING ...` | The stamp. `$3` is the event's size. `<store-wide gap>` is a subquery for the gap columns of the row with the key `*` (one index probe; there is usually no such row). `<db clock>` is `floor(extract(epoch FROM clock_timestamp()))::bigint`. `<binding>` is the store's fingerprint and schema version, read here, under the lock, and checked before anything else happens. The key's counters, clock and gap are read here by every call and never taken from the cache; the key's events get a new generation, and the one they had is what a cached copy of them is checked against. |
| 5 | `WITH gone AS (DELETE FROM events WHERE key_id = $1 AND seq < (first seq with ts >= cutoff) RETURNING size) UPDATE keys SET live = live - count, bytes = bytes - sum ...` | Only with `max_horizon`. Walks the key's primary key from its oldest event and stops at the first live one: O(deleted). |
| 5a | `UPDATE keys SET gap_at = NULL, gap_count = 0, gap_cause = NULL WHERE key_id = $1` | Only when the key has a gap and the stamp is at or past its `clearsAt`. |
| 6 | `SELECT ts, size, CASE WHEN run <= $b THEN event END FROM (SELECT ..., sum(size) OVER (ORDER BY seq) AS run FROM events WHERE key_id = $1 [AND ts >= cutoff] ORDER BY seq LIMIT historyLimit) w WHERE run - size <= $b ORDER BY seq` | Decision kinds only. The window, bounded in rows and in bytes by the query: the first row that takes the running total past the bound comes back without its event, as the sign that there is more, and nothing after it comes back at all. Not sent when this process holds a copy of the key's events that step 4 showed to be current ([docs/incremental.md](incremental.md#the-postgres-window-cache)): such a copy has exactly the number and bytes of events the key's counters say, which step 4 has already checked against the limits. |
| 7 | none | `decide(window + this event, gap)`: the engine's decision step, in this process. With an open gap it is the gap denial, and no provider is asked. Otherwise information providers are asked and awaited here, with the key locked and the transaction open. |
| 8 | `INSERT INTO events (key_id, seq, ts, event, size, decision, idem, policy) VALUES (...)` | The event, its size and the decision made about it, together, with the idempotency key if there is one and, for a decision, the fingerprint of what decided it. |
| 9 | `COMMIT` | The result is returned only if the server answers with the `COMMIT` tag. |

Six or seven round trips for a decision, five or six for a history-only event;
one more with an idempotency key; one fewer when the window comes from the
cache.
If the key is full (`historyLimit` events, or `maxWindowBytes` bytes) the
transaction is rolled back after step 5 and the event refused.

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
  3a to 8 are separate statements that start after step 3 returned, so each
  sees every earlier holder's committed work. That is the whole argument, and
  it is why the lock is a statement of its own and nothing is read in the
  same statement as the lock: not the window, and not what the store is bound
  to. (The binding used to be read by the lock statement, on a snapshot from
  before the wait. A store re-bound while a call waited for its key was then
  written to under the old definition. `hardening.pgtest.ts` holds a key,
  re-binds the store and requires the waiting call to be refused.)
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
- If the database clock steps **forwards** and comes back (a bad time source,
  a failover to a server whose clock is ahead), every key stamped meanwhile
  keeps the later time: the clamp above holds it there, and its events are
  all stamped with that same second until real time catches up. On such a
  key a window such as `within 1h` does not move: what was inside it stays
  inside. That errs towards seeing more history, so a `forbid` keeps firing
  and a rate limit keeps counting; a `permit` that needs something recent
  keeps being satisfied by what was recent when the clock jumped. The clamp
  is not relaxed (a key's time must not run backwards), so the store says so
  instead: every outcome on such a key carries `clockAheadSeconds`, and
  `onClockSkew({ key, aheadSeconds, ts })` is called when that is more than
  `clockSkewToleranceSeconds` (default 60). Treat it as an alert about the
  database's clock. While the clock is ahead nothing can tell: the store has
  no second clock to compare with, and events recorded then, and `prune()`
  run then, take the wrong time at face value. Old events expire early.
- Many events share one second. `seq`, a per-key counter incremented under the
  lock, orders them; the window is read `ORDER BY seq`, and `previous` means
  the event with the next lower `seq`.
- Clocks are per key. Keys do not see each other's events, so there is nothing
  for a global order to mean.
- The client's `ts` plays no part: it is zeroed before the conformance check
  and is not among the parameters of any statement.
- The test suites need to replay traces that carry their own timestamps, and
  to simulate a clock that steps. In the repository, `src/internal/test-hooks.ts`
  lets a test replace a store's clock with a function. That module is not
  published: the build puts an inert stub in its place in `dist/` (a store
  has no hooks and there is nothing to set), and `npm run pack:check` proves
  it from the installed tarball by importing every shipped file by path.
  There is no option, environment variable or constructor argument either.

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
  be earlier than the one the deletion was measured from. It also clears the
  gaps of keys whose clock has passed them.
- `prune({ dropEmptyKeys: true })` also deletes the bookkeeping row of a key
  that has no events left and no open gap. That row is what remembers the key's last stamp,
  so after dropping it a key that comes back starts from the clock again. With
  no events left there is nothing for a new stamp to be out of order with, but
  if you need stamps to be monotonic per key for all time (for an audit trail
  kept elsewhere, say), leave it off. It is off by default.

Without `max_horizon` nothing is ever deleted, `prune()` only counts gaps, and
`historyLimit` is what stops a key growing for ever.

**`historyLimit` is per key** (default 100,000), as in the in-memory store.
When a key holds that many live events, a new one is refused ("history is
full"), a request on it is denied, and the transaction is rolled back so that
the refusal changes nothing. The window query carries the same limit, so a
decision never reads more than `historyLimit` rows even if the counter has
been tampered with.

**Bytes are bounded too, and they are the same bytes as in memory.**
`maxEventBytes` (default 4 MiB) is checked against the event's size before a
connection is used, and the size is stored with the row (`events.size`).
`maxWindowBytes` (default 64 MiB) bounds the sizes of one key's live events
together: the key's row keeps the total (`bytes`) under the lock and a write
that would pass the bound is refused; and the window query stops at the bound
by itself (step 6), summing the stored sizes, so the rows beyond it never
leave the database, whatever the counter says. The size is the engine's
estimate of the heap the decoded event holds
([What an event is counted at](#what-an-event-is-counted-at)), not the length
of the stored text. So the two stores refuse the same events for the same
reasons (`test/postgres/hardening.pgtest.ts` runs generated events near each
limit through both), and a window a decision loads is bounded in the heap it
takes, not in the text it was read from: a decoded window of 64 MiB by this
count was measured at no more than 64 MiB of heap (an event decoded from its
row is counted at 1.00 to 2.25 times what it holds). The text of one event
can be up to about three times its size (text that is all `\uXXXX` escapes),
so one row is at most about 12 MiB of text under the default.

An event recorded before this (by a development build that counted encoded
text) has no size; see
[Schema, versions and the definition fingerprint](#schema-versions-and-the-definition-fingerprint).

There is no bound on the store as a whole: a global count would need a lock
that every key shares. Total size is yours to manage: declare `max_horizon`
and run `prune()`.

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
128 characters. **It must be chosen by your own trusted code** (a request id
the gateway assigns), never by the party being authorized: whoever can choose
it can ask for an earlier allow of the same event again without a new
decision being made. With one:

- If that partition key's history already holds an event recorded under the
  key, the call records nothing, stamps nothing, asks no provider and decides
  nothing. It returns the stored `ts` and `seq`, with `replayed: true`, and:
  - a history-only event replays as recorded;
  - a denied request replays as denied, always;
  - an allowed request replays as allowed only while the allow is still this
    engine's to repeat: it was decided under the same policies, schemas,
    verdict-changing options and providers (a SHA-256 over them is stored
    with every decision; of the providers it covers the declarations, the
    names implemented, the `evaluation` mode and the caller's
    `providers.version`, which is how a change in a provider's code or data
    is told to it: docs/providers.md, "Versions and replays"), it is no more
    than `maxReplayAgeSeconds` old on the database clock (default 300; a
    positive, finite number, or the engine is not built), it is not stamped
    ahead of the database clock, and
    the key has no open gap (under `onHistoryGap: 'deny'`). Otherwise the
    answer is `recorded: true, replayed: true` with a deny whose `code` is
    `stale-replay` and whose error says which of these it was. Nothing is
    decided again: re-deciding would need the event recorded a second time.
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
  new decision and nothing new is recorded, so it can be an allow that a
  fresh decision would no longer give: the key may have filled since, or a
  later event may have changed the answer. That is what a retry means (the
  first call's answer, for the first call's request), and it is why the key
  must be yours, why the age is bounded, and why a policy change or a gap
  ends it. Use a key once per logical request.
- **After a deploy that changes policies, retries of earlier allows are
  denied** (`stale-replay`) until the caller makes the request anew. Replicas
  running different policy sets deny each other's replays for the same
  reason.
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

### Gaps in the Postgres store

[History gaps](#history-gaps) describes what a gap is. Here it lives in the
key's row (`gap_at`, `gap_count`, `gap_cause`), so it survives restarts and
every engine on the store sees it.

- **Opening.** The refused event's transaction has rolled back (or never
  started) by the time the engine knows it was refused, so the gap is
  written by a short transaction of its own: take the key's lock, check the
  binding, and set `gap_at = GREATEST(gap_at, last_ts, <db clock>)`,
  `gap_count = gap_count + 1`, `gap_cause` on the key's row, creating the row
  if the key has never recorded anything. The event is absent and the gap is
  present.
- **Waiting for the key.** The gap's transaction waits for the key's lock
  with a timeout of its own, `gapLockTimeoutMs`: by default ten times
  `lockTimeoutMs`, or the connection's own `lock_timeout` when
  `lockTimeoutMs` is not set. A response that arrives while a slow decision
  holds its key gives up on being recorded after `lockTimeoutMs`; the record
  that it was lost waits longer, because losing that is worse than waiting.
- **If that transaction fails**, the gap is pending: see
  [A gap that cannot be written](#a-gap-that-cannot-be-written).
- **Honouring.** The stamp statement (step 4) returns the key's gap; while it
  is open the engine's gap denial is what is stored and returned. An engine
  with `onHistoryGap: 'report'` ignores a gap it finds and opens none.
- **Clearing.** By the first write to the key stamped at or past `clearsAt`
  (step 5a), by `prune()` for keys nobody writes to, or by
  `await engine.acknowledgeGap(key)`: one transaction under the key's lock
  that returns the gap it cleared, or null. `prune({ dropEmptyKeys: true })`
  never drops a key whose gap is open.
- **Clearing all of them.** `await engine.acknowledgeGaps(filter?)` clears the
  gaps of every key no transaction is writing to with one statement, which
  waits for nobody, and then each of the few it passed over under its key's
  lock; the gaps this engine has pending are cleared with them (with `seen`,
  those of them that came from `pendingGaps()` and are still the same: gaps of
  the database and pending ones are never taken for each other, and
  `acknowledgeGap` tells them apart the same way). It resolves
  with the number cleared. What happens meanwhile: a history event lost once
  that statement has begun stays pending or is added to its key's gap, which
  then stands, earlier losses included, and denies; a pending gap
  that another transaction was writing at that moment commits afterwards and
  stands; another engine's pending gaps are its own, and are written when it
  can. So look at `gaps()` afterwards, and call it again if it lists something
  you meant to clear. 715,000 gaps took about 11 s: a `statement_timeout` or
  `query_timeout` on the pool must allow for that (when one strikes, nothing
  is cleared), or use an engine on a pool without them for this one call.
- **Listing.** `await engine.gaps({ limit? })` (default 1,000; a partial
  index covers it) and `await engine.gap(key)`, which answers with the key's
  own gap or else the store-wide one. A gap whose `clearsAt` the database
  clock has passed is not listed, whether or not it has been cleared from the
  row yet. `prune()` resolves with the number of rows that still have a gap
  (`gaps`) and of keys among them that hold no event (`gapOnlyKeys`), also
  when there is no `max_horizon` and it deletes nothing.
  `engine.pendingGaps()` lists what this engine has not been able to
  write.
- **Room.** A gap is the key's row: a key that has only ever lost events has
  a row with `live = 0`, a date, a count and a reason of at most 200
  characters. `prune()` clears the gaps the database clock has passed and,
  with `dropEmptyKeys`, deletes the rows that held nothing else. The store
  has no bound on its number of rows, for gaps as for events: the database
  is the bound.
- **Replays.** A retry with an idempotency key does not return a stored allow
  for a key with an open gap.
- **`commitUnknown` on a history-only event opens a gap.** The event may in
  fact be there; the gap says it may not be.

#### A gap that cannot be written

The gap is written by a transaction that needs what the lost event's
transaction just failed to get: a connection, and the key's lock. When the
pool is exhausted or the database unreachable, it fails too. The engine then
does not let go of it.

- **Before the database is asked**, the loss is put on a list in the engine's
  memory, by key. It comes off that list only when a transaction that wrote
  it is confirmed committed.
- **The engine denies the key.** Every later call for the key writes the
  pending gap first, inside its own transaction and under the key's lock,
  before it reads or decides anything (step 3p). So a decision that commits
  was decided with the gap in the key's row, and is denied by it
  (`code: 'history-gap'`); the gap commits with it or not at all. A decision
  whose transaction fails, or that is refused, is a deny that says the gap is
  still pending. An idempotency-key replay is not answered with a stored
  allow either.
- **A background retry** writes pending gaps without waiting for traffic on
  their keys: one attempt at each, then a wait that doubles from 200 ms to 30
  seconds, for as long as any is pending. Its timer does not keep the process
  alive.
- **It is bounded.** At most `maxPendingGaps` keys (default 10,000) are
  pending at once; a key is at most 4,096 characters, so no one event can use
  up the room. A gap there is no room for is not
  dropped: it becomes the pending store-wide gap, this engine denies every
  key, and when the database is reachable the store-wide gap is written to
  the row `*`, dated at the latest clock of any key, where every engine on
  the store honours it for every key until it is acknowledged
  (`acknowledgeGap('*')`) or has aged out. `outcome.storeWideGap` marks the
  event that did it, with its key in `outcome.lostKey`, and every decision it
  denies.
- **`await engine.close()`** stops the retry, makes one more attempt, and
  resolves with the gaps that are still pending: the ones the process is
  about to forget. After it the engine refuses every call.
- **The outcome says so.** `outcome.gapError` is
  `{ key, cause, error, pending: true }`, and `onRefused` is told that the
  gap could not be recorded yet, that this engine is denying on its account,
  and that no other engine is.

**What this leaves open.** Until a pending gap is written, it exists in one
process:

> Another engine on the same store does not know of a pending gap. Between
> the moment an engine fails to record a history event and the moment that
> engine writes the gap (its next call on the key, or its background retry,
> whichever first reaches the database), a decision on that key made by a
> different engine is made over history that lacks the event and is not
> denied on its account. If the engine holding the pending gap stops before
> writing it, the gap is lost: `close()` returns it, and a process that is
> killed reports nothing. The outcome of the refused event (`gapError`,
> `onRefused`) is the only durable trace, and only if the caller keeps it.

A deployment that cannot accept that window sends a key's events and
decisions through one engine (route by partition key), so that the engine
that loses an event is the one that decides next.

The count of a gap written this way can be too high, never too low: two calls
can each write the same pending loss when the second gets the key's lock
before this process has heard that the first committed.

### Schema, versions and the definition fingerprint

`migrate()` creates, under `schema` and `prefix` (defaults `public`,
`dogwood_`):

```sql
dogwood_meta   (singleton, schema_version, fingerprint, definition, created_at, updated_at, epoch uuid)
dogwood_keys   (key_id identity primary key, key_hash bigint, key text collate "C",
                last_ts bigint, last_seq bigint, live bigint, bytes bigint,
                gap_at bigint, gap_count bigint, gap_cause text, gen uuid)
                index dogwood_keys_hash_idx (key_hash)
                index dogwood_keys_gap_idx (key_id) where gap_at is not null
dogwood_events (key_id references dogwood_keys, seq bigint, ts bigint, event text, size bigint, decision text,
                idem text collate "C", policy text collate "C", primary key (key_id, seq))
                unique index dogwood_events_idem_idx (key_id, idem) where idem is not null
```

`event` is the versioned JSON encoding from `src/codec.ts` (printable ASCII;
compound values are tagged arrays and integers are strings, so nothing is lost
to JSON numbers or key reordering). It is `text`, not `jsonb`, because `jsonb`
cannot hold `\u0000` and normalizes what it stores. Cast it in ad hoc queries
(`event::json`) if you want to look inside. `decision` is
`{"allowed":…,"rules":[…],"errors":[…]}` (with `"code"` when the engine denied
for a limit or a gap) for decision kinds and NULL otherwise.
`idem` is the caller's idempotency key, or NULL. `policy` is the SHA-256 of
the policies, schemas and verdict-changing options the decision was made
under, which is what a replay compares.
`size` is the event's size as the engine counted it when it was recorded
([What an event is counted at](#what-an-event-is-counted-at)): what the limits
compare, in both stores. `live` and `bytes` are the number and the sizes
together of the events the key currently holds, kept under the key lock so
that the limit checks do not count rows. `gap_at`, `gap_count` and
`gap_cause` are the key's open gap. The row with the key `*`, which is not a
partition key, holds the store-wide gap when there is one.
`gen` is a random value replaced by every committed write to the key's events
(an event recorded, events pruned), and `meta.epoch` one for the whole store,
replaced by `invalidateCaches()` and by a change of definition: together they
are how an engine knows whether the copy of a key's events it holds in memory
is still what the database holds
([docs/incremental.md](incremental.md#the-postgres-window-cache)).

Nothing has been released, so these columns (`gen`, `epoch` and `size`
included) are part of schema version 1. `migrate()` creates them; it does not
alter a version 1 store created by an earlier development build, and there is
no upgrade: the sizes of its events were never computed. Such a store fails
closed. The description the fingerprint is taken from names the table layout
(`layout: 2`), so a store made before `size` has another fingerprint: every
transaction on it is refused on its first read ("written under a different
event schema or partition definition, or by an earlier build"), a request is
denied, and nothing is written. `migrate()` refuses it by name ("made by an
earlier development build ... it cannot be upgraded"), with or without
`allowDefinitionChange`. And if its fingerprint were forced, the database
itself refuses the first statement that names the missing column. Start such
a store again under another `prefix`.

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
- the versions of the key encoding and the event encoding, and of the table
  layout.

Every transaction compares it, in its first statement after the one that
takes the key lock, and a mismatch is a refusal: an engine with different pins would file
events under different keys, and one with a shorter `max_horizon` would delete
what another still needs. Comments and whitespace in the event schema do not
matter; anything else in it does.

Not in the fingerprint, on purpose: the policies and the Cedar schema
(changing them is what a deploy is), `max_window` (it limits which policies
load, not what is stored), and engine options such as `historyLimit`. Two
consequences to know: replicas with different `historyLimit` values each apply
their own; and if you change the type of an action's input in the Cedar
schema, events recorded under the old type stay in history as they were
recorded. (The policies and schemas do have a fingerprint of their own, kept
with each decision: see [Idempotent retries](#idempotent-retries).)

To change the event schema of a store that holds history, either start a new
store (another `prefix`) or, after checking that the stored history still
means the same under the new schema, run
`engine.migrate({ allowDefinitionChange: true })` once. Engines still running
with the old schema are refused from then on.

### Failures: what the caller is told and what the database holds

`process` resolves with an outcome whatever goes wrong: `recorded: false` and
a `reason`, and for a decision kind a deny. That includes being handed
something that is not an event (`null`, a number), and a failure that throws
a value which cannot be turned into text. (Both used to escape: `process(null)`
threw a `TypeError`, and a thrown object without a prototype rejected the
promise.) What `onRefused` and `onClockSkew` throw is ignored. The operator
calls do reject when they fail: `migrate`, `prune`, `history`, `gaps`, `gap`,
`acknowledgeGap` and `acknowledgeGaps`.

For a history-only event, every refusal in this table also opens a gap on the
event's key under the default `onHistoryGap: 'deny'`, unless the event could
not be attributed to a key or its key would be too long. If the gap cannot be
written either, the outcome reports `gapError` with `pending: true` and the engine keeps it
([A gap that cannot be written](#a-gap-that-cannot-be-written)).

| What happened | Caller is told | In the database |
|---|---|---|
| Not an event, or not plain well-formed data | refusal, no transaction opened | nothing |
| Event does not conform, unknown kind or action | refusal, no transaction opened | nothing |
| Event larger than `maxEventBytes`, or over the bounds on one event | refusal, no transaction opened | nothing |
| Partition key longer than 4,096 characters | refusal, no transaction opened, no gap | nothing |
| No connection, pool exhausted, query timeout | refusal | nothing (rolled back, or never started) |
| Waited longer than `lockTimeoutMs` (or the connection's `lock_timeout`) for the key | refusal | nothing |
| Store not migrated, newer schema version, other fingerprint | refusal | nothing |
| Key is full (`historyLimit` events or `maxWindowBytes` bytes) | refusal ("history is full") | nothing (rolled back) |
| More calls waiting on the key, or in all, than `maxPendingPerKey` / `maxPending` | refusal, `code: 'queue-full'`, no transaction opened | nothing |
| The key has an open gap, or the store has a store-wide one | deny, `code: 'history-gap'`, `recorded: true` | the event, with the deny |
| This engine has a pending gap for the key | deny, `code: 'history-gap'`; `recorded: true` if the call's transaction committed (the gap was written in it), else a refusal that says the gap is still pending | the gap and the event with the deny, or nothing |
| `process` after `close()` | refusal ("the engine is closed") | nothing |
| Any statement fails, or the process dies mid-transaction | refusal, or no answer | nothing (rolled back by the server) |
| Policy evaluation error (a failing policy), or an engine limit (step budget: `code: 'step-budget'`) | deny with the error, `recorded: true` | the event, with the deny |
| An information provider fails, rejects or runs out of time | deny with the provider's error, `recorded: true` | the event, with the deny |
| Connection lost, or session ended by the server, while a provider is awaited | refusal | nothing (the server rolled back) |
| Idempotency key already used for a different event, or not a valid key | refusal | nothing new |
| Idempotency key already used for this event | the stored outcome, `replayed: true`; for a stored allow that may not be repeated, a deny with `code: 'stale-replay'` | nothing new |
| The pool throws when the connection is given back, after COMMIT was confirmed | the outcome of the committed transaction | the event |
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
- **Clock.** Keep the database server's clock disciplined; it is the one
  clock the store trusts. A step backwards holds the affected keys' time
  still until the clock catches up. A step *forwards* expires history early
  and, once corrected, leaves the keys stamped meanwhile ahead of the clock:
  their outcomes carry `clockAheadSeconds`, and `onClockSkew` is called past
  `clockSkewToleranceSeconds`. Alert on `onClockSkew`. See
  [Timestamps](#timestamps).
- **Refusals and gaps.** Pass `onRefused` and alert on it, and on
  `outcome.gapError` above all: with `pending: true` one engine is holding a
  gap the others cannot see yet. Have a procedure for
  [gaps](#gaps-in-the-postgres-store): by default a refused history event
  locks its key until the gap ages out or `acknowledgeGap` is called, and a
  store-wide gap (`gaps()` lists it under the key `*`) locks every key.
- **Stopping a process.** `await engine.close()` before exit, and log what it
  returns: those are gaps that were never written. An engine that is killed
  takes its pending gaps with it.
- **Memory.** What a process holds is the window cache (`cache.maxBytes`,
  128 MiB of events by default, and their indexes, which are not counted),
  the window of each decision in progress (`maxWindowBytes`, 64 MiB, when it
  is not the cached one) and the text of the rows being read (about half the
  size for ASCII, up to three times it). The defaults fit a 1 GiB heap with a
  handful of large keys being decided at once; for many large keys at once,
  lower `maxWindowBytes` or raise `--max-old-space-size`.
- **Idempotency keys** are assigned by your gateway, not taken from the
  party being authorized. See [Idempotent retries](#idempotent-retries).
- **Deploys.** Run `migrate()` before starting engines on a new version.
  Changing policies needs nothing. Changing the event schema is a fingerprint
  change: see above.
- **Looking at history.** `engine.history(engine.keyOf(event))` returns a
  key's stored events and decisions, decoded. It is a plain snapshot read, for
  audit and debugging.
- **Editing the tables by hand** is at your own risk: keep `keys.live` and
  `keys.bytes` equal to the number and total `size` of the key's rows, and
  never reuse a `seq`. Afterwards call
  `engine.invalidateCaches()` once (from any engine on the store), or restart
  every process: an engine that holds a key's events in its cache does not
  read the event rows again while the key's row looks unchanged.
- **The window cache.** On by default: each process keeps the decoded events
  of recently used keys, up to `cache.maxEvents` events (default 200,000) and
  `cache.maxBytes` bytes of events by their size (default 128 MiB) over
  `cache.maxKeys` keys (default 5,000). Over a bound, the keys used longest
  ago are dropped; the key used last always stays, so no key is too large to
  cache and what bounds one key is `historyLimit` and `maxWindowBytes`. It
  holds events and nothing else: a key's counters, clock and gap come from its
  row in every transaction. `engine.store.cacheStats()` reports hits, misses
  and stale entries. `cache: false` turns it off; decisions then rescan the
  window they read. See
  [docs/incremental.md](incremental.md#the-postgres-window-cache).

### Limits

- **A decision reads its key's whole window from the database when this
  process has no current copy of it**: the first decision on a key, the first
  after another process wrote to the key, a key the cache has dropped to make
  room for others, or always with `cache: false`. That read and the index build are linear in the
  key's live events. With a current copy the cost of a decision does not
  depend on the size of the key
  ([docs/incremental.md](incremental.md#measurements)). What the cache does
  not notice is an edit to event rows made behind the store's back that leaves
  the key's row as it was; see "Editing the tables by hand" above.
- **Seconds.** Timestamps are whole seconds, as in the language. Order within
  a second is by `seq`.
- **Retries are only idempotent if you pass an idempotency key**, and only
  for as long as the event is retained.
- **The keys table only grows** unless you run `prune({ dropEmptyKeys: true })`.
  It is one small row per key ever seen.
- **`historyLimit` and `maxWindowBytes` are per key**, not bounds on the
  whole store.
- **A pending gap is one engine's** until it is written, and is lost if that
  engine dies first
  ([A gap that cannot be written](#a-gap-that-cannot-be-written)).
- **A window is decoded in one piece.** Reading a key's window that this
  process does not hold decodes every row before the decision is made, on
  the event loop and outside the step budget. The window is bounded
  (`maxWindowBytes`, `historyLimit`), so the stall is too, but for a full
  key it is long: lower the limits for keys you cannot afford to wait on.
- **The local queue is bounded** (`maxPendingPerKey`, `maxPending`): calls
  beyond it are refused at once, before a connection is used.
- **A driver result without a command tag counts as a confirmed COMMIT.**
  `pg` always sets one; a stand-in pool that does not must.
- **A stored event is trusted to be what the store wrote.** `decodeEvent`
  refuses anything that is not a well-formed encoding, but it reads text that
  `encodeEvent` would not have produced (a duplicated top-level JSON key, an
  integer written `-0`). Whoever can write the tables can write history.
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
store against a naive oracle (per-key time, limits and gaps included),
`processAsync` ordering per partition key, the key and event encodings, and
the packaging rules (the main entry point's import graph reaches no
dependency and no Postgres code). `test/hardening.test.ts` has one test per
engine finding of the security review, and the gap tests for the in-memory
store. `node test/security/replay-findings.ts` replays the review's
reproducers and prints one line per finding.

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
- `test/postgres/hardening.pgtest.ts`: guarantees 11 and 12, and the findings
  of the security review that concern the store, one test each: the event is
  copied when `process` is called; a stored allow is replayed only under the
  same policies, while fresh and without a gap; the byte bounds, with the
  window query stopping in the database; the bounded local queue; no option
  or test switch read through the prototype chain; the binding read under
  the lock (a key is held while the store is re-bound); the clock-ahead
  signal; gaps that survive a new engine, are seen through a second pool, are
  written when the event's transaction rolls back at each point, clear at the
  horizon edge and by `acknowledgeGap`; a gap that cannot be written (the
  database unreachable; the key busy for longer than the gap waits) kept
  pending, denying the key in that engine, written first by its next call on
  the key and by the background retry, bounded, turned into the store-wide
  gap when there is no room, and reported by `close()`; both stores refusing
  the same generated events near each limit; a store from before events
  carried their size failing closed; the no-pins attribution; every way an
  event is refused and whether it leaves a gap (`test/lost-events.ts`);
  clearing many gaps at once against losses, decisions and the retry; and
  `process` not rejecting.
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
  same ones. Both engines run with `onHistoryGap: 'report'` there, because
  the corpus records what the reference does. Policy sets that both
  validators reject are loaded through the same test-only module
  (`src/internal/unvalidated.ts`) as there; like the test clock, it is not in
  the published package.

Without `DOGWOOD_PG_URL` these fail with a message; they do not skip.
