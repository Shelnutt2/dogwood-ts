# Incremental evaluation

A decision used to walk its partition key's whole window for every temporal
condition, and with the Postgres store it also read and decoded that window
from the database every time. This document describes what replaced that: how
a temporal condition is evaluated from per-key indexes, how policies are found
for a request, what the Postgres store keeps in memory and why that is safe,
what the step budget counts, and where the limits are.

Nothing here changes what is decided. The rescanning evaluator
(`src/temporal.ts`, `Monitor`) is still in the tree: it is the definition the
incremental evaluator is tested against, and it is what runs whenever an index
is not available.

Contents: [the idea](#the-idea) · [plans](#plans) · [the plan report](#the-plan-report) ·
[indexes](#indexes) · [when the rescanning evaluator runs](#when-the-rescanning-evaluator-runs) ·
[finding policies](#finding-policies) · [the step budget](#the-step-budget) ·
[the in-memory store](#the-in-memory-store) · [the Postgres window cache](#the-postgres-window-cache) ·
[providers](#providers) · [how it is tested](#how-it-is-tested) · [measurements](#measurements) ·
[limits](#limits)

## The idea

The index proposes; the evaluator decides.

A temporal condition asks about the events of one partition key:
`formerly within 1h Approve::response{ input.invoice: context.input.invoice }`
asks whether some event in the last hour is an approval of this invoice. The
rescanning evaluator answers by looking at every event of the last hour. The
incremental evaluator keeps, per key, the approvals grouped by invoice, each
group a list of positions in ascending order; it looks up this invoice's
group, takes the newest position, and evaluates the condition at that event
exactly as the rescanning evaluator would.

That last step is the design. An index is only ever used to find the
timepoints worth evaluating. Every timepoint it names is then checked against
the event itself by the same code path that checks it during a rescan: same
predicate match, same window test, same variable bindings. So a bucket that
named too many events would cost time and nothing else. What must hold for
correctness is the other direction, that a bucket names every event that can
satisfy the loop, and that is a property of how buckets are built (below), not
of the condition. Two aggregates are the exception, answered from the index
without visiting events; they are described under [plans](#plans) together
with the checks they make.

## Plans

At policy load every `temporal { ... }` block is compiled into a plan
(`src/incremental.ts`): the condition itself, with each loop over history
annotated with how it finds its candidates. There are three kinds of loop.

| Loop | What the rescan does | What the plan does when it can |
|---|---|---|
| `formerly within W body`, and `count`/`sum` over timepoints | evaluates `body` at every event in the window | finds a predicate every satisfying timepoint must match (the loop's *driver*), and visits only the events in the driver's bucket that lie in the window |
| `left since within W right`, the anchors | evaluates `right` at every event in the window | the same, with a driver for `right` |
| `left since within W right`, the steps after an anchor | evaluates `left` at every event after the anchor | `!P since ...`: looks for the first event after the anchor in `P`'s bucket (a violation), instead of checking that every step is not `P`. `P since ...`: counts `P`'s bucket over the range and compares with the number of steps |

A driver is a predicate that is a necessary conjunct of the loop's body: in
`formerly within 1h (Pay::request{ input.doc: d } && !Revoke::request{ input.doc: d })`
it is the `Pay` predicate. Its arguments decide the bucket: an argument
equated with a literal, a request-side term (`context.input.doc`,
`principal`) or a variable already bound where the loop runs becomes a *key
path* of the index, and the bucket is the one whose key is the values those
terms have now. An argument that binds a fresh variable or is `_` becomes a
*presence path*: the event must log it to be in the index at all.

Two shapes are answered without visiting the events in between
(`OperatorPlan.access`):

- `range-count`: `count_within(W, P{...})`, and `P since ...` when the left
  side is one predicate. The answer is the number of bucket entries whose
  positions fall in the window, found by two binary searches.
- `prefix-sum`: `sum_within(x, W, P{ path: x, ... })`. Each bucket carries the
  running total of the summed path; the answer is a difference of two of them.

Both are taken only when the driver covers its predicate exactly (an event is
in the bucket if and only if the predicate matches it), when the window's
timestamps are in order, and when every variable is bound the way the compiler
assumed. The events at both ends of the range are still matched against the
predicate, and a miss there is an index disagreement (a deny).

`for` binders, `exists`, `tp(t)`, arithmetic, comparisons, nested loops and
negation are evaluated as the rescanning evaluator evaluates them; only the
loops change. Where the rescanning evaluator removes duplicate rows of variable
bindings (`exists`, the anchors of `since`), so does the incremental one, so
what follows a binder is asked once per distinct binding in both.

### Order and settling

`formerly` and the anchors of `since` are visited newest first, as in the
reference interpreter. A `since` whose anchor binds nothing settles at its
newest anchor: every older anchor asks the same question over more steps.

### Timestamps that are not in order

A store may hold a key's events out of timestamp order (`monotonicTime:
false`). Position order is then not time order, and "in the window" is not a
contiguous range. The index knows exactly where timestamps step backwards
(`KeyIndex.sortedBetween`), and for a window that contains such a step the
range-count and prefix-sum answers are not used, binary search by time is not
used, and every candidate is tested against the window individually.

## The plan report

`engine.plan()` (and `PostgresEngine.plan()`) returns what was compiled, for
benchmarks and for anyone who wants to know what a policy set costs:

```ts
const plan = engine.plan();
plan.summary;      // { conditions: 5, indexed: 5, partial: 0, rescan: 0 }
plan.conditions;   // one entry per temporal block: policy, clause, block, mode, reason, operators
plan.indexes;      // what is kept per partition key
plan.policies;     // { total, byAction, anyAction }
```

`mode` is one of:

- `indexed`: no loop over history visits more than an index names.
- `partial`: evaluated by the incremental evaluator, but at least one loop
  walks its whole window; `reason` says how many and why, and `operators` has
  `access: 'scan'` with a `note` for each.
- `rescan`: evaluated by the rescanning evaluator; `reason` says why.

Over the reference corpora and the documentation examples (986 temporal
conditions; `node test/incremental/equivalence.ts --corpora` prints this):
974 are `indexed`, 12 are `partial`, none is `rescan`. The 12:

- 7: a `since` whose left side is more than one predicate. The anchors are
  found through the index; the steps after an anchor are checked one by one.
- 4: a `formerly` whose body has no predicate that every satisfying timepoint
  must match (for example a body that is only a negation or a comparison).
- 1: a `since` whose anchor has no such predicate.

## Indexes

An index (`src/history-index.ts`, `KeyIndex`) belongs to one partition key and
one set of policies. It is a function of the key's live events and nothing
else: the store that holds the events appends to it when it appends an event
and evicts from it when it drops the oldest one. It is never updated by a
decision, so evaluating a decision again (see [providers](#providers)) reads
the same index state.

An index has one or more *specs*. A spec names a signature (namespace, action,
kind), its key paths, its presence paths and optionally a summed path. An
event of that signature that logs every one of those paths is filed in the
bucket named by the values of its key paths. Positions are absolute (the n-th
event the index has seen is at n for as long as the index lives), so eviction
never renumbers anything: a bucket just advances its head.

Specs are shared: two conditions that look up the same thing use one spec, and
a bucket holding a single event is stored as a number.

Values are compared for bucket membership by a key text that is equal exactly
when Cedar's `==` holds (tested against `equals` over every pair of a value
table). Sets, records, and strings and entity ids longer than 256 characters
are *not keyable*: an event whose key value is one of those is in no bucket of
that spec, and a lookup with such a value does not use the index (the loop
walks its window). That keeps a lookup's cost bounded whatever the events
hold.

### When an index and its history disagree

Everything detected is an error, and an error is a deny
(`history index disagrees with history (...)`):

- The index does not hold as many events as the window the store handed over,
  or does not cover it.
- A bucket names a position whose event is of another signature.
- A range-count or prefix-sum range whose end events do not match the
  predicate.
- On eviction, the evicted event is not the head of the buckets it should be
  the head of (the index is marked broken and refuses from then on).

What is not detected: an index that is consistently the index of some other
history with the same kinds of events at the same positions. A store that
hands out such an index is broken in a way the engine cannot see from inside a
decision; the debug switch below exists to find that class of bug in a store.

## When the rescanning evaluator runs

- `Options.incremental: false`. Nothing is read from any index: temporal
  conditions are rescanned and every policy is considered. This is the oracle
  configuration.
- The store handed the decision a window without an index (a custom
  `HistoryStore` that does not keep one, or the Postgres store with its cache
  off).
- The condition could not be compiled: nested more than 200 deep, or a
  variable named like a request attribute. Its mode in the report is `rescan`.
  No condition in the corpora is.
- A decision that waited for a provider and whose window has since been
  evicted from the index (see [providers](#providers)).

And one loop at a time, inside the incremental evaluator: a loop with no
driver, a lookup with a value that is not keyable, or a variable that is not
bound the way the compiler assumed. That loop walks its window exactly as the
rescanning evaluator does.

None of these is a guess: each is the rescanning evaluator's own answer.

## Finding policies

`src/policy-index.ts` files policies under what their scope requires: the
action (`action == A` under A, `action in G` under G), then the principal and
resource requirement (an exact entity, an entity type, or nothing). A request
looks under its action, under every group its action is in, and under "any".

It is a filter in front of the scope check, never instead of it. Every policy
it returns still has its whole scope checked, and it must return every policy
whose scope can match. Policies come back in policy order, so `Decision.rules`
and the order of errors are what they are without it. A policy is only ever
left out because its scope rules it out, which is also the only reason the
full scan would not have evaluated its conditions; a policy that would have
raised an error still raises it.

Policy load is linear in the number of rules; no quadratic step was found in
parsing, macro expansion, validation or type checking when profiling 10,000
rules.

## The step budget

Every decision has one budget (`Options.stepBudget`, default 500,000), shared
by everything that decision does: both temporal evaluators, Cedar expression
evaluation, and the decision rule. A decision that runs out is a deny whose
error ends in `temporal evaluation budget exceeded` and whose `code` is
`'step-budget'`. The exception is the engine's one class for a limit reached,
`EngineLimitError` (`src/errors.ts`), with that code: running out of steps is
told from an error in a policy by class, never by message, and it is never
one of the errors `onPolicyError: 'skip'` may skip.

The step budget is the one bound on the work of evaluating a decision. The
other limits bound something else, and stay separate for that reason:

- `hierarchy-budget` (1,000,000 edges in one walk of the entity hierarchy,
  fixed) is a backstop inside the walk itself. During a decision every edge
  is also a step, so under the default step budget the walk runs out of steps
  first; the fixed limit is what stops a walk made with no budget (a caller
  of `isIn` outside a decision) or under a `stepBudget` raised above it.
- The bounds on one event (100,000 values, 16 Mi characters, 128 levels,
  `maxEventBytes`), on one key (`historyLimit`, `maxWindowBytes`), on macro
  expansion and on the `processAsync` queue bound the size of what is taken
  in, before evaluation. Work that is proportional to those and is not
  evaluation (copying an event, reading and decoding a key's window from
  Postgres, building a key's index on first use) is bounded by them and is
  not charged in steps.

A step is a unit of work that takes a small, bounded time whatever the events
hold. What is charged (`src/budget.ts`):

| Work | Steps |
|---|---|
| A condition node evaluated at a timepoint, in either temporal evaluator | 1 |
| An event a loop looks at and finds outside its window (windows with timestamps out of order only; an ordered window is bounded by binary search and the loop stops at its edge) | 1 |
| Finding out whether a window's timestamps are in order, when the store's index does not already know (rescanning only) | 1 per event, once per decision |
| Copying the variable bindings, beyond 8 of them (rescanning only) | 1 per 8 bindings |
| A Cedar expression node | 1 |
| A policy considered for the request | 1 |
| A node of the entity hierarchy reached while answering `in` | 1 |
| Comparing, keying or searching values: `==`, `contains`, `containsAll`, `containsAny`, removing duplicate rows | 1 per set member and record field on both sides, 1 per 256 characters of a string |
| `like` | 1 per 256 turns of the matching loop |
| An extension constructor (`decimal`, `ip`, `datetime`, `duration`) | 1 per 256 characters of its argument |

Set equality, `containsAll` and `containsAny` are linear in the sizes of the
sets (members are hashed by a canonical key; sets of 8 or fewer are compared
directly), and are charged per member either way.

What a step is for an indexed plan: the same things. A lookup in an index is
part of the node that makes it (one step); each candidate the index names is
evaluated as a timepoint and charged as one; a range-count or prefix-sum costs
the node and the two end checks. The incremental evaluator charges no more
than the rescanning evaluator for the same decision: the generated equivalence
runs check that on every decision the rescan finishes, and the comparison
treats "the incremental evaluator ran out where the rescan did not" as a
failure. A decision over one of the common rule shapes (a permit and one
indexed rule) takes 4 or 5 steps whatever the size of the key, measured at
1,000, 10,000 and 100,000 events; rescanning, the same decisions take 1,100 to
3,500 steps at 1,000 events and a hundred times that at 100,000.

Each evaluation gets a fresh budget. A decision that waits for providers is
evaluated again as results arrive, and each of those evaluations is bounded by
the budget on its own.

### Choosing the default

The default has to make the worst decision end in well under a second. Worst
cases measured on the development machine (12 threads, under a load average of
15 to 24) cost between 0.13 and 0.9 microseconds a step, so 500,000 steps end
in roughly 0.1 to 0.5 seconds. The largest decision in the reference corpora
takes 144 steps rescanning and 100 incrementally
(`test/incremental/equivalence.ts --corpora` prints both and fails if either
comes within a factor of 10 of the default).

The proposed target "budget exhausted: a deny within 50 ms" is **not met**:
decisions built to exhaust the default budget were denied after 78 to 214 ms
in the measurements below. The default stays at 500,000; lowering it would
meet the target at the price of the windows in the next section.

### How large a window the default budget allows

Measured on one key filled to the default per-key limits (99,800 events; at
these events' size that is also 94% of the default `maxWindowBytes`), one
permit and the rule named, steps for one decision:

| Rule | From the index | Rescanning |
|---|---:|---:|
| `formerly within` one predicate | 4 | 199,610 |
| `count_within` | 4 | 107,809 |
| `sum_within` | 4 | 349,349 |
| `!P since within A` | 5 | 199,635 |
| all four together | 14 | 557,072 (denied at 500,000) |
| a `partial` plan: `formerly within` over five negated predicates, never satisfied | 848,436 (denied at 500,000) | 948,272 (denied at 500,000) |

So:

- **With an index a key at the default `historyLimit` is nowhere near the
  budget**: 14 steps of 500,000 for the four rules together, whatever the
  size of the key. There is no window size at which an indexed plan runs out.
- **Rescanning costs about 1 step per event once per decision** (finding out
  whether the window is in time order) **plus 0.1 to 2.5 per event per rule**
  (`count_within` 0.08, `formerly` and `since` 1.0, `sum_within` 2.5). One
  such rule fits the default budget at any size a key can have by default
  (the costliest, `sum_within`, would run out at about 143,000 events, past
  `historyLimit`). The four together (5.6 steps per event) run out at about
  **89,600 events**, inside the default `historyLimit`.
- **A loop the planner could not give a driver** (`partial` in the plan
  report) walks its window in both evaluators and costs one step per event
  plus one per condition node evaluated there. The example above (8.5 steps
  per event) runs out at about **58,800 events**. How many steps a loop takes
  per event depends on the condition inside it; `engine.plan()` says which
  conditions have such a loop.

The deny in each case is recorded and reads `policy N: temporal evaluation
budget exceeded` with `code: 'step-budget'`. This applies to
`incremental: false`, to a custom store that keeps no index, to the Postgres
store with `cache: false`, and to `partial` and `rescan` conditions with any
store. If you run that way on purpose over large keys, raise `stepBudget`
deliberately, knowing that it is also the bound on how long a hostile history
can keep a decision busy, or lower `historyLimit` to what the budget covers.

## The in-memory store

`MemoryStore` keeps each key's indexes beside its events
(`HistoryWindow.index`, `RecordRequest.indexer`). An index is built the first
time an engine asks for it on a key (one pass over the key's live events) and
maintained on every append and eviction after that; `max_horizon` eviction
removes events from the index as it removes them from the key, and a key with
no events keeps nothing.

Engines with different policies can share one store: each gets the index its
own policies need, recognised by a signature of the specs. A key keeps at most
two indexes, and one nobody has asked for during the last 64 appends to the
key (or as many appends as the key holds events, if more) is dropped, which is
what happens to the index of a policy set that was replaced.

Memory: see [measurements](#measurements). The indexes for the four common
rule shapes together cost tens of bytes per retained event, against about
1,600 bytes for the retained event itself.

## The Postgres window cache

Without the cache, every decision through `PostgresEngine` reads its key's
live events from the database and decodes them; there is then no index either,
so conditions are rescanned. With it (the default), each process keeps, for
the keys it has decided on recently, the decoded window and its index
(`src/window-cache.ts`), and a decision reads the key's events from the
database only when that copy is missing or out of date.

```ts
new PostgresEngine(options, { pool, cache: { maxEvents: 200_000, maxBytes: 128 * 1024 * 1024, maxKeys: 5_000 } }); // the defaults
new PostgresEngine(options, { pool, cache: false });                                 // read the window every time
engine.store.cacheStats(); // { keys, events, bytes, hits, stale, misses, evicted }
await engine.invalidateCaches();
```

The cache is bounded over all the keys it holds: by events (`maxEvents`), by
the bytes of their stored form (`maxBytes`, counted as the store counts
`maxWindowBytes`) and by keys (`maxKeys`). Over a bound, the keys used longest
ago are dropped. **The key used last always stays, whatever its size**: no
key is too large to cache, so there is no size at which a key stops being
decided from an index. What bounds one key is what bounds it in the database,
`historyLimit` and `maxWindowBytes`, and the defaults hold two keys at those
limits. Memory is therefore bounded by the larger of the cache's bounds and
one key at its limits (plus the windows of decisions in flight, which exist
with or without the cache). A cached event and its share of the index took
about 1,800 bytes of heap where its stored form is 387 bytes (measured on
20,000 events of the shape the measurements below use): a cache full to the
default `maxEvents` with such events is about 360 MB of heap. Size
`maxEvents` and `maxBytes` for the keys that are busy at the same time and
for the memory the process has, with that ratio in mind.

### What is cached, and what is read every time

The cache holds a key's decoded events and the index over them. Nothing else.
Everything a decision or a refusal depends on besides the events is read from
the key's row by the statement that stamps the event, under the key's lock, in
every call, whether the window comes from the cache or not:

| What #11's hardening denies or refuses on | Where it comes from | Rides on `gen`? |
|---|---|---|
| An open gap on the key (`history-gap`), opened or acknowledged by any engine | `keys.gap_at`, `gap_count`, `gap_cause`, read by the stamp statement under the lock | No: read every call. `openGap` and `acknowledgeGap` do not change `gen`, and need not |
| A gap clearing by itself at `clearsAt` | the key's clock from the same statement | No |
| A stale replay (`stale-replay`): other policies, too old, a gap since | the stored event's row and the key's row, read by the replay statement under the lock; a replay returns before the cache is looked at | No: the cache is not involved |
| The key is full (`historyLimit`, `maxWindowBytes`) | `keys.live` and `keys.bytes` from the stamp statement, checked before the cache is looked at | No |
| The clock-skew signal (`clockAheadSeconds`, `onClockSkew`) | `keys.last_ts` and the database clock from the stamp statement | No |
| Which events are in the window | the cached copy, if current | **Yes**: this is the one thing `gen` vouches for |

A cached window is used only if it holds exactly the number of events and the
number of bytes the key's counters say, so a cached window is within
`historyLimit` and `maxWindowBytes` exactly when the counters are, and those
were just checked. `test/postgres/cache.pgtest.ts` has a test for each row:
a gap opened by engine B while engine A holds the window (A denies, from its
cached window), acknowledged by B (A allows again), a stale replay with the
window cached, a key filled by B (A is refused), and the clock signal on a
cache hit.

### Why a cached window can be trusted

It is not trusted; it is checked, inside the transaction, under the key's
lock, against state that every writer maintains. The store's schema has, for
this:

- `keys.gen`, a random UUID per key row, replaced by every committed write to
  that key: every recorded event, and every `prune()` that deletes events of
  the key.
- `meta.epoch`, a random UUID for the whole store, replaced by
  `invalidateCaches()` and by binding the store to a changed event schema.

The statement that stamps an event (already the one that takes the database
clock and advances the key's sequence number) now also sets a new `gen` and
returns the previous one, and the epoch. A cached window carries the epoch,
the key row's id, the `gen` and the sequence number it was built from. It is
used only if, with the key lock held:

- the epoch is the store's current epoch,
- the key row is the same row,
- the row's previous `gen` is the cached one,
- the new sequence number is the cached one plus one,
- as many events, of as many bytes, have just expired in the database as
  expire from the cached window at the same cutoff, and
- the numbers of live events and of bytes the key row counts are the numbers
  the cached window holds.

Otherwise it is discarded, counted as `stale`, and the window is read from the
database as it would be with no cache.

Because `gen` is random and replaced by every write, a cached window whose
`gen` matches was built from exactly the state the key row is in: no other
engine, process or `prune()` has committed a write to the key since. The key
lock means none can while the transaction runs. So two engines, or two
processes, sharing one database cannot see each other's stale state: each
write by one makes the other's copy of that key stale, and it is rebuilt on
its next decision there.

An entry is taken out of the cache while a transaction works on it and put
back only after that transaction's COMMIT is confirmed. A transaction that
fails, is refused, or whose commit outcome is unknown puts nothing back, so
the next decision on that key reads the database. An idempotent replay
(`idempotencyKey` seen before) writes nothing and leaves the cache alone.

Every writer maintains `gen`: the columns are part of schema version 1, which
is the only version there is (nothing has been released). A store created by
a development build from before these columns must be recreated; this code
fails closed on one (the first statement fails on the missing column, and the
request is refused and denied).

### What it catches and what it does not

| Change to the database | Caught? |
|---|---|
| Another engine or process records an event on the key | Yes: new `gen` |
| `prune()` from any process deletes events of the key | Yes: new `gen` |
| The key's row is deleted and recreated, or the tables are truncated | Yes: another row id and `gen`, or no row |
| The database is restored from a backup | Yes: a key written to since the backup has another `gen` in the restored database than in any cache |
| Events are deleted by hand and `keys.live` or `keys.bytes` is corrected to match | Yes: the count or the bytes differ |
| `invalidateCaches()` from any engine | Yes: new epoch; every process discards every cached window at its next decision on each key |
| **Event rows are edited or deleted by hand while the key row (`gen`, `last_seq`, `live`, `bytes`) is left as it was** | **No** |

The last row is the hazard. Nothing in a decision's transaction reads the
event rows when the cache is valid, which is the point of the cache, so an
edit that leaves the key row alone is invisible to a process that has the key
cached. The operator procedure after any out-of-band change to the tables:

```ts
await engine.invalidateCaches();   // once, from any engine on the store
```

or restart every process, or run with `cache: false`. The same applies to the
retention test that rewrites an event's timestamp by hand
(`test/postgres/store.pgtest.ts`): it calls `invalidateCaches()` afterwards.

A restore from backup deserves one more sentence: if the backup is restored
and no event was recorded on a key between the backup and the restore, the
cached window for that key is still the true state of that key, and it is
used. That is correct, not a miss.

### Everything else is unchanged

One transaction per event, the key lock, timestamps from the database, an
allow only after a confirmed COMMIT, retention, and idempotent retries are as
`docs/stores.md` describes them; the cache removes one read from the
transaction and adds one column to one statement. The whole Postgres suite and
the corpus conformance run pass with the cache on and off
(`DOGWOOD_PG_CACHE=off npm run test:postgres`; the switch is read by the
tests' helpers, it is not an option of the library).

## Providers

`processAsync` appends the event, then evaluates the decision, possibly
several times as provider results arrive. The decision is a pure function of
(the window as of the event, the event, the results so far):

- The index is updated once, when the store appends the event. No evaluation
  writes to it.
- A decision that has to wait keeps its own copy of the window and the
  position of its event in the index. When it is evaluated again, the index
  may have moved on (later events appended). Positions are absolute, so the
  evaluator reads the index as of that position: later entries are beyond the
  range it looks at.
- If events of that window have meanwhile been evicted from the index, the
  decision is evaluated by rescanning its copy of the window.

## How it is tested

- `node test/incremental/equivalence.ts --corpora`: every trace of every
  reference corpus and documentation example, under five option variants
  (both `onHistoryGap` settings among them), decided by an incremental and a
  rescanning engine side by side; every outcome compared (allowed,
  determining rules, errors, the limit code, recorded or refused, the gap a
  refusal left). With `--postgres`, the same through two Postgres stores,
  cache on and off, under both `onHistoryGap` settings.
- `node test/incremental/equivalence.ts --seed N --decisions M`: generated
  policy sets and traces (`test/incremental/generate.ts`, a seeded generator
  with no dependencies): window edges, equal timestamps, timestamps going
  backwards, `max_horizon` eviction, many keys, thresholds at exactly N,
  `historyLimit` refusals, errors inside conditions, tiny step budgets,
  `onPolicyError: 'skip'`, policy sets that only load without validation,
  values that are not keyable, shadowed binders, and refused history events
  under both `onHistoryGap` settings (a quarter of the sets under the
  default, `'deny'`).
- `test/incremental/incremental.test.ts` (under `npm test`): the plan report,
  bucket keys against `equals`, index maintenance, stores without an index,
  wrong indexes, engines sharing a store, decisions that wait for providers,
  the policy index against a full scan on random policy sets.
- `test/budget.test.ts`: the budget accounting, and the three reproducers of
  the finding that the budget did not bound a decision's work.
- `test/postgres/cache.pgtest.ts`: the window cache, including every row of
  the two tables above.
- CI runs the corpus run and a fixed-seed generated run in the `test` job,
  and in the `postgres` job the Postgres suite with the cache on and off and
  the corpus run through Postgres.
- The generator was checked by mutation: 22 deliberate faults in the
  evaluators, the index and the policy index. 21 are caught by the generated
  runs or the unit tests. The one that is not removes a run-time guard for a
  state the compiler's analysis does not produce.

### The debug switch

With `DOGWOOD_ASSERT_INCREMENTAL=1` in the environment, every decision is
reached both ways and a difference is a deny whose error begins
`INCREMENTAL EVALUATION MISMATCH`. It is not part of the API and costs a
rescan per decision. `npm test`, the conformance run and both differentials
pass with it on.

## Measurements

`node --expose-gc test/incremental/measure.ts [--quick]` prints all of this,
with the machine and its load. The numbers below are from one shared 12-thread
machine (AMD Ryzen 5 3600X, 31 GB, Node 22.19) with a load average between 8
and 18 from other work while they were taken, so they are pessimistic and
noisy; the script repeats each measurement three times and prints the spread.
They are what one run gave, not a guarantee.

What the runs change from the defaults: `historyLimit` is raised above
100,000 for the large keys; the rescanning engine is given a step budget large
enough to finish (under the default it is denied on the large keys, which is
the budget doing its job); the incremental engine always runs under the
default budget.

### In memory, one key

Four rules on one partition key (separation of duty with `formerly`, a rate
cap with `count_within`, a spend cap with `sum_within`, "not revoked since
granted" with `since`), all over 24 hours or 1 hour, `max_horizon = 24h`, the
key held at a steady size (every append evicts about one event). Latency of a
decision in milliseconds, all four rules loaded:

| Live events on the key | Indexed p50 | Indexed p99 | Rescanning p50 | Rescanning p99 |
|---:|---:|---:|---:|---:|
| 100 | 0.023 | 0.046 | 0.155 | 0.695 |
| 10,000 | 0.022 | 0.040 | 22.4 | 32.0 |
| 100,000 | 0.036 | 0.068 | 374 | 392 |
| 1,000,000 | 0.033 | 0.23 | 5,880 | 5,889 |

At 1,000,000 events the three runs' p99 were 0.084, 0.23 and 3.2 ms, and the
slowest single decision of 6,000 took 7.4 ms (garbage collection of a 1.6 GB
heap; the process peaked at 2.6 GB resident). Each rule alone at 1,000,000
events: p50 0.020 to 0.029 ms and p99 0.049 to 0.097 ms indexed, against 81
ms (`count_within`) to 4.2 s (`sum_within`) rescanning. Indexed throughput on
one thread, all four rules loaded, was 17,000 decisions a second at 1,000,000
events and 25,000 to 42,000 at the smaller sizes.

Memory: about 1,600 bytes of heap per retained event, and for the indexes of
these four rules 101 bytes per event at 10,000 events on the key, 26 at
100,000 and 18 at 1,000,000. Building a key's index on first use took 19 ms,
207 ms and 2.8 s at those sizes.

### Rule sets

Five rule shapes over 50 actions; 2,000 events on the key. "Rescanning" is
`incremental: false`: every policy considered, every window rescanned.

| Rules | Load | Indexed p50 | Indexed p99 | Rescanning p50 | Rescanning p99 |
|---:|---:|---:|---:|---:|---:|
| 10 | 11 ms | 0.013 | 0.041 | 0.018 | 2.1 |
| 100 | 29 ms | 0.021 | 0.047 | 1.27 | 4.9 |
| 1,000 | 245 ms | 0.061 | 0.15 | 11.8 | 44 |
| 10,000 | 1.8 s (1.6 to 2.4) | 0.71 | 2.2 | 100 | 318 |

About 200 of the 10,000 rules name a given request's action, and those are
the ones a decision considers.

**Since the validator audit that 10,000-rule set no longer loads under the
default event schema, and the reference refuses it too.** The reference
rewrites every temporal condition to a key-local form when the event schema
has a universal pin (the default one pins `callerPrincipal`), and charges the
nodes that rewrite creates to one budget of 1,000,000 for the whole policy
text; the validator now counts the same charges (`src/relativize-budget.ts`).
These rules cost about 200 nodes each (250 for each temporal condition), so
about 5,000 of them fit: the reference's `dogwood validate` accepts the first
5,000 and refuses the 10,000 with `lowering exceeds the node budget of
1000000`, at rule 5,012. Under an event schema with no pin nothing is
rewritten and both accept all 10,000. Measured again on that footing (one
quick run, load average 7):

| Rules | Event schema | Load | Indexed p50 | Indexed p99 | Rescanning p50 | Rescanning p99 |
|---:|---|---:|---:|---:|---:|---:|
| 1,000 | default | 191 ms | 0.053 | 0.17 | 10.5 | 45 |
| 5,000 | default | 695 ms (618 to 815) | 0.21 | 0.61 | 66 | 103 |
| 10,000 | default | refused at load, as by the reference | | | | |
| 10,000 | default without its pin | 1.15 s (1.15 to 1.23) | 0.40 | 1.1 | 99 | 268 |

So the number of temporal rules one policy set can hold under a pinned event
schema is bounded by the reference's lowering budget, not by this engine:
how many depends on the size of the conditions.

### Many keys

20,000 partition keys with 10 events each: p50 0.033 ms, p99 0.14 ms indexed;
p50 0.058 ms, p99 0.14 ms rescanning. On keys this small the index buys
little and costs about 200 bytes per retained event (each key has its own
small index).

### Out of steps

Policies built to exhaust the budget (three nested windows over 3,000 events)
are denied after 78 to 214 ms under the default budget across the runs, by either evaluator.
The three reproducers of the budget finding, which ran for 447 s, 14 s and 43
s before, now end in 0.1 s (a budget deny), 0.03 s (the right answer, in
linear time) and 0.1 s (a budget deny).

### Postgres

A local PostgreSQL 16 test cluster as `scripts/pg-test-cluster.sh` sets it up,
**with `fsync` off**: these are not the numbers of a durable server, and a
real one adds its commit latency to every figure. One key, four rules,
decisions one at a time; the database stamps events with its own clock, so
nothing expires during the run and each measured decision adds an event.
(When these rows were measured the cache's default held 50,000 events and a
larger key was not cached, so `cache.maxEvents` was raised; now the key used
last always stays and the rows need nothing raised but `historyLimit`.)

| Live events on the key | Cache on p50 | Cache on p99 | Cache off p50 | Cache off p99 | First decision after another engine wrote to the key |
|---:|---:|---:|---:|---:|---:|
| 100 | 0.90 | 1.7 | 4.7 | 6.3 | 5.6 |
| 1,000 | 0.78 | 1.2 | 16 | 27 | 22 |
| 10,000 | 0.64 | 0.82 | 132 | 155 | 146 |
| 100,000 | 0.63 | 1.6 | 1,554 | 1,760 | 1,313 |

With the cache off the 100,000-event decisions only finish because the run
raises the step budget; under the default they are denied.

Sixteen writers in one process, always busy, over 2,000 keys (a pool of 16
connections). This is a closed loop at saturation: one Node thread does the
encoding, decoding and deciding for all sixteen, so the latencies are mostly
time spent waiting for that thread, and throughput is the figure to read.

| Keys hold | Cache | p50 | p99 | Decisions a second |
|---|---|---:|---:|---:|
| 10 to 13 events | on (default bounds) | 3.4 | 8.2 | 4,100 |
| 10 to 13 events | off | 6.8 | 17 | 2,200 |
| 50 to 66 events | on (default bounds; all 132,000 events held, none evicted) | 3.7 | 8.8 | 3,900 |
| 50 to 66 events | off | 14 | 24 | 1,100 |

The last two rows are from one run at a load average of 7 to 9, after the
cache's default bounds became 200,000 events and 128 MiB. Under the earlier
default of 50,000 events the same working set did not fit and the cache
evicted constantly (p50 8.8 to 12 ms, 1,200 to 1,700 decisions a second);
the same run with the cache off gave p50 15 to 18 ms on a busier machine.

### After the engine hardening

The tables above were measured before this work was rebased onto the engine
hardening (per-event snapshots and bounds, per-key limits, history gaps).
Two rows were measured again on the rebased code, alternating with the
earlier build on the same machine at a load average of 10 to 12:

| Row | Before | After |
|---|---|---|
| In memory, 100,000 events, four rules, indexed | p50 0.025 to 0.026 ms, p99 0.046 ms | p50 0.031 to 0.037 ms, p99 0.051 to 0.123 ms |
| Postgres, 10,000 events, cache on | p50 0.70 to 0.71 ms, p99 1.9 to 2.0 ms | p50 0.70 to 0.80 ms, p99 1.4 to 2.2 ms |

The in-memory difference is the work the hardening does on every call before
the decision (the event is copied and measured once at entry): a `process`
call with one unconditional permit and no temporal condition took 9.1
microseconds before either change, 12.0 with the hardening alone, 10.5 with
incremental evaluation alone and 13.2 with both (best of 24 runs of 100,000
calls each). Through Postgres it disappears in the round trips. A retained
event now takes about 1,930 bytes of heap in the in-memory store (1,600
before).

## Limits

- **An index is built on first use.** The first decision on a key by an
  engine with a new policy set, and the first decision on a key after a
  Postgres cache miss or a stale entry, pays one pass over the key's live
  events (and, for Postgres, the read and decode of the window).
- **Keys that other processes write to constantly get little from the
  Postgres cache.** Every write by another process makes this process's copy
  stale. Decisions on one key are serialized across processes anyway; route a
  key's traffic to one process where you can.
- **Loops without a driver walk their window** (`partial` in the plan report),
  and so do lookups by values that are not keyable. They are bounded by the
  step budget like everything else.
- **Without an index the default step budget denies decisions over large
  windows** (see [how large a window the default budget
  allows](#how-large-a-window-the-default-budget-allows) for the figures):
  several typical rules rescanned together run out at about 90,000 events on
  a key, and a `partial` loop can run out sooner. With the Postgres store
  that is `cache: false`; with the cache on, no key is too large to be cached
  and indexed.
- **Out-of-band edits to event rows** are not noticed by a process that has
  the key cached (see above).
- **The eviction check is cheap, not complete**: it notices an evicted event
  that is not at the head of its buckets, not every way a store could evict
  the wrong event.
- Conditions nested more than 200 deep are rescanned rather than compiled.
