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
when this was written, and the benchmark suite measures it again on every run
(`probe-step-budget`; [docs/performance.md](performance.md) has the current
figures). The default stays at 500,000; lowering it would meet the target at
the price of the windows in the next section.

### How large a window the default budget allows

Measured on one key of 99,800 events (just under the default
`historyLimit`), one permit and the rule named, steps for one decision.
Holding that many needs `maxWindowBytes` raised: sizes are estimates of heap
([docs/stores.md](stores.md#what-an-event-is-counted-at)), these events count
at about 2,400 bytes each, and at the default 64 MiB a key of them is full at
about 27,900.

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

Under the default `maxWindowBytes` a key of events of this size stops at
about 27,900, below each of those three figures (the four rules together
take about 156,000 steps there): they are reached by a deployment that raises
`maxWindowBytes`, which is then also raising what a rescan can cost.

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
their bytes (`maxBytes`) and by keys (`maxKeys`). Bytes are counted as the
store counts `maxWindowBytes`: by the size recorded with each event, which is
the engine's upper estimate of the heap the event holds
([docs/stores.md](stores.md#what-an-event-is-counted-at)), not the length of
its stored text. Over a bound, the keys used longest ago are dropped. **The
key used last always stays, whatever its size**: no key is too large to
cache, so there is no size at which a key stops being decided from an index.
What bounds one key is what bounds it in the database, `historyLimit` and
`maxWindowBytes`, and the defaults hold two keys at those limits. Memory is
therefore bounded by the larger of the cache's bounds and one key at its
limits (plus the windows of decisions in flight, which exist with or without
the cache). The indexes are not counted. Measured with small requests (a
principal, a resource and an input of two fields, like the events of the
measurements below) and an index for each of two conditions: a cache
filled to the default `maxBytes` held 54,324 events over 39 keys, each
counted at 2,401 bytes (its stored text is 387), and took 86 MB of heap, the
indexes included: 1,580 bytes an event. For events like these the byte bound
is reached long before `maxEvents`, and the count is above the heap. An
index can cost more than that for conditions with many distinct keys; size
`maxBytes` for the memory the process has.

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

The measurements are in [docs/performance.md](performance.md). They come from
the benchmark suite under `bench/` (`npm run bench:quick`, `npm run bench`),
which runs every scenario twice on the same input: as the engine evaluates by
default, and with `incremental: false` (through Postgres, `cache: false`), and
checks that the two gave the same verdicts. The script that used to print this
section's tables, `test/incremental/measure.ts`, was folded into that suite:

| What this section had | Where it is now |
|---|---|
| In memory, one key, 100 to 1,000,000 events | `history-*`, with the heap per retained event before and after the indexes are built |
| Rule sets, and the 10,000-rule set the validator refuses under a pinned event schema | `probe-rule-limit` (the same five rule shapes over 50 actions, with the reference validator's answer beside this one's) and `rules-*` |
| Many keys | `keys-*` |
| Out of steps | `probe-step-budget` |
| Postgres, one key and concurrent writers, cache on and off | `postgres-*` |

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
