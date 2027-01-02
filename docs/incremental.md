# How evaluation works

A temporal condition asks about the past events of one partition key. This page
describes how the engine answers without reading that key's whole history: the
plans and indexes, how to see them with `engine.plan()`, when it rescans
instead, the step budget that bounds every decision, and the Postgres window
cache. Measurements are in [performance.md](performance.md).

- [The idea](#the-idea)
- [Plans](#plans)
- [The plan report](#the-plan-report)
- [Indexes](#indexes)
- [When the rescanning evaluator runs](#when-the-rescanning-evaluator-runs)
- [Finding policies](#finding-policies)
- [The step budget](#the-step-budget)
  - [What is charged](#what-is-charged)
  - [Choosing the default](#choosing-the-default)
  - [How large a window the default budget allows](#how-large-a-window-the-default-budget-allows)
- [The in-memory store](#the-in-memory-store)
- [The Postgres window cache](#the-postgres-window-cache)
- [Providers](#providers)
- [Limits](#limits)

## The idea

The index proposes; the evaluator decides.

`formerly within 1h Approve::response{ input.invoice: context.input.invoice }`
asks whether some event in the last hour is an approval of this invoice. The
rescanning evaluator (`Monitor` in `src/temporal.ts`) looks at every event of the
last hour. The incremental evaluator (`src/incremental.ts`) keeps, per key, the
approvals grouped by invoice, each group a list of positions in ascending
order. It looks up this invoice's group and takes the newest position.

It then evaluates the condition at that event exactly as a rescan would: same
predicate match, same window test, same variable bindings. A bucket that named
too many events would therefore cost time and nothing else. What correctness
needs is that a bucket names every event that can satisfy the loop, which is a
property of how buckets are built. Two aggregates are answered from the index
without visiting events; [Plans](#plans) says under which checks.

The rescanning evaluator is the definition. The tests hold the incremental one
to it on every corpus and on generated histories
([testing.md](testing.md#incremental-against-rescanning-evaluation)).

## Plans

When an engine is constructed, every `temporal { ... }` block is compiled into a
plan: the condition itself, with each loop over history annotated with how it
finds its candidates.

| Loop | A rescan | The plan, when it can |
|---|---|---|
| `formerly within W body`, and `count`/`sum` over timepoints | evaluates `body` at every event in the window | finds a predicate every satisfying timepoint must match (the *driver*) and visits only the events in the driver's bucket that lie in the window |
| `left since within W right`, the anchors | evaluates `right` at every event in the window | the same, with a driver for `right` |
| `left since within W right`, the steps after an anchor | evaluates `left` at every event after the anchor | `!P since ...`: looks for the first event after the anchor in `P`'s bucket. `P since ...`: counts `P`'s bucket over the range and compares it with the number of steps |

A driver is a predicate that is a necessary conjunct of the loop's body. In
`formerly within 1h (Pay::request{ input.doc: d } && !Revoke::request{ input.doc: d })`
it is the `Pay` predicate. An argument equated with a literal, a request-side
term (`context.input.doc`, `principal`) or a variable already bound where the
loop runs becomes a *key path*: the bucket is the one whose key is the values
those terms have now. An argument that binds a fresh variable or is `_` becomes
a *presence path*: the event must log it to be in the index at all.

Two shapes are answered without visiting the events in between:

- `range-count`, for `count_within(W, P{...})` and for `P since ...` with a
  single predicate on the left: the number of bucket entries whose positions
  fall in the window, found by two binary searches.
- `prefix-sum`, for `sum_within(x, W, P{ path: x, ... })`: each bucket carries a
  running total, and the answer is a difference of two of them.

Both are taken only when an event is in the bucket if and only if the predicate
matches it, when the window's timestamps are in order, and when every variable
is bound the way the compiler assumed. The events at both ends of the range are
still matched against the predicate, and a miss there is a deny.

`formerly` and the anchors of `since` are visited newest first. A `since` whose
anchor binds nothing settles at its newest anchor. `for` binders, `exists`,
`tp(t)`, arithmetic, comparisons, nested loops and negation are evaluated as a
rescan evaluates them.

**Timestamps that are not in order.** With `monotonicTime: false` a key's events
may be out of time order, and "in the window" is then not a contiguous range.
The index knows where timestamps step backwards. For a window that contains such
a step, range counts, prefix sums and binary search by time are not used, and
every candidate is tested against the window individually. Under an event schema
with partition pins, a decision that reaches a condition using `previous` or
`since` on such a key is denied with `code: 'unordered-history'`, whichever
evaluator runs.

## The plan report

`engine.plan()`, on both engines, returns what was compiled:

```ts
const plan = engine.plan();
plan.incremental;  // whether this engine evaluates incrementally at all
plan.summary;      // { conditions: 5, indexed: 5, enumerating: 0, partial: 0, rescan: 0 }
plan.conditions;   // one entry per temporal block: policy, clause, block, mode, reason, operators
plan.indexes;      // what is kept per partition key
plan.policies;     // { total, byAction, anyAction }
```

| `mode` | What it means | Cost of a decision |
|---|---|---|
| `indexed` | no loop visits more than an index names, and none has to visit all of it | does not grow with the key's history |
| `enumerating` | a count or sum that is not a `range-count` or `prefix-sum` collects a row from every event its loops visit | proportional to the matching events in the window |
| `partial` | at least one loop walks its whole window | proportional to the window |
| `rescan` | evaluated by the rescanning evaluator | proportional to the window |

`reason` says why. Each entry of `operators` has an `access`: `seek` (a lookup
that takes the events its index names newest first and stops at the first that
satisfies it, or reads all of them in its window when none does),
`range-count`, `prefix-sum`, `enumerate` or `scan`, with a `note` where it scans
or enumerates.

What to expect of common shapes:

- **`enumerating`**: a count of distinct values (`count_distinct_within`, or any
  `count for (x: T). where (...)` without a timepoint binder) and a sum over
  distinct rows. On a key of 99,000 events, one a second, a count of distinct
  documents takes 305 steps over a minute and 432,005 over a day, which is 86% of
  the default budget. A count of calls over the same windows takes 4.
- **`partial`**: a `since` whose left side is more than one predicate, and a
  `formerly` or a `since` anchor whose body has no predicate every satisfying
  timepoint must match (only a negation or a comparison, say).
- **`rescan`**: a condition that cannot be compiled, or an engine that keeps no
  index ([below](#when-the-rescanning-evaluator-runs)).

Of the 986 temporal conditions in the reference corpora and documentation
examples, 785 are `indexed`, 189 `enumerating`, 12 `partial` and none `rescan`.

## Indexes

An index (`KeyIndex` in `src/history-index.ts`) belongs to one partition key and
one set of policies. It is a function of the key's live events and nothing else:
the store appends to it when it appends an event and evicts from it when it drops
the oldest one. A decision never updates it.

It has one or more *specs*. A spec names a signature (namespace, action, kind),
its key paths, its presence paths and optionally a summed path. An event of that
signature that logs all of those paths is filed in the bucket named by the values
of its key paths. Conditions that look up the same thing share a spec. Positions
are absolute, so eviction never renumbers anything.

Values are filed by a key text that is equal exactly when Cedar's `==` holds.
Sets, records, and strings and entity ids longer than 256 characters are *not
keyable*: an event whose key value is one of those is in no bucket, and a lookup
with such a value walks its window instead.

**When an index and its history disagree**, everything detected is a deny
(`history index disagrees with history (...)`):

- the index does not cover the window, or holds another number of events;
- a bucket names a position whose event has another signature;
- an end event of a range count or prefix sum does not match the predicate;
- an evicted event is not at the head of the buckets it should head, after which
  the index refuses from then on.

An index that is consistently the index of some other history, with the same
kinds of events at the same positions, is not detected. That would be a broken
store, and [assert mode](testing.md#assert-mode) exists to find it in tests.

## When the rescanning evaluator runs

For every temporal condition of a decision:

- `incremental: false`. Nothing is read from an index, and every policy is
  considered.
- The store handed over a window without an index: a store of your own that keeps
  none, or the Postgres store with `cache: false`.
- A decision waited for a provider, and events of its window have since been
  evicted from the index.

For one condition, whose mode is then `rescan`: it is nested more than 200 deep,
or a variable is named like a request attribute.

For one loop inside the incremental evaluator: it has no driver, it looks up a
value that is not keyable, or a variable is not bound the way the compiler
assumed. That loop walks its window exactly as the rescanning evaluator does.

The verdict is the same in every case. What changes is the cost.

## Finding policies

`src/policy-index.ts` files policies under what their scope requires: the action
(`action == A`, `action in G`, or any), then the principal and resource (an exact
entity, an entity type, or nothing). A request looks under its action, every
group its action is in, and "any".

This is a filter in front of the scope check and never replaces it: every policy
it returns still has its whole scope checked. A policy is left out only because
its scope rules it out, so a policy that would have raised an error still raises
it. Policies come back in policy order, which keeps `Decision.rules` and the
order of errors the same.

## The step budget

Every decision has one budget, `stepBudget`, 500,000 steps by default. It bounds
all the work of evaluating that decision: both temporal evaluators, Cedar
expressions, the entity hierarchy and the decision rule. A decision that runs out
is denied with `code: 'step-budget'` and the error
`policy N: evaluation step budget exceeded`. It ends there; no later policy is
considered. `onPolicyError: 'skip'` never skips it.

Each evaluation gets a fresh budget. A decision that waits for providers is
evaluated again as results arrive, and each of those evaluations is bounded on
its own.

Other limits bound other things:

- `hierarchy-budget` (1,000,000 steps, fixed) bounds the hierarchies of the
  schema at load, and is a backstop inside a walk of the entity hierarchy made
  under a raised `stepBudget`.
- The limits on [one event and one key](stores.md#limits), on macro expansion and
  on the `processAsync` queue bound what is taken in. Work proportional to those
  that is not evaluation (copying an event, decoding a window from Postgres,
  building an index on first use) is not charged in steps.
- What a provider does is bounded by its [time budget](providers.md#timeouts).

### What is charged

A step is a unit of work that takes a small, bounded time whatever the events
hold. One rule makes that true. Whoever sends an event chooses how long its
strings are and how large its sets, so **work in proportion to a size the event
chose is either done once a decision for each distinct value, or charged by that
size**. An operation that reads such a value each time it is asked, and charges a
single step for it, is a way around the budget.

| Work | Cost in the size of what it reads | Steps |
|---|---|---|
| A condition node evaluated at a timepoint, in either temporal evaluator | constant | 1 |
| An event a loop looks at and finds outside its window (windows with timestamps out of order only) | constant | 1 |
| Finding out whether a window's timestamps are in order, when the store's index does not already know (rescanning only) | events | 1 per event, once per decision |
| Copying the variable bindings, beyond 8 of them (rescanning only) | bindings; the values are not copied | 1 per 8 bindings |
| A Cedar expression node | constant | 1 |
| A policy considered for the request | constant | 1 |
| A row a predicate yields where rows are collected: under a quantifier, at the anchor of a `since`, in a count or a sum that is not read off the index | constant, and its key as below | 4, on top of the node |
| A policy whose evaluation ends in an error | constant | 32 |
| Knowing which entity a value names: building its uid, `Type::"id"`, and finding it among the request's entities | characters of type and id | 1 per 64 characters of a text over 256; once per decision for each object that names an entity (the principal, a value of the context, a literal of a policy) |
| An attribute, `has` or a tag of an entity, after that; `is` | constant | part of the node |
| Finding a field, an attribute or a tag by a name or key over 256 characters | characters of the name | 1 per 256 characters; a tag's key over 16,383, 1 per 64, and the entity's own such keys once per decision |
| Working out what an entity is a descendant of, the first time a decision asks `in` of it | edges; characters of the parents' uids | 1 per edge followed; 1 per 64 characters of a parent uid over 256, once per decision for each entity walked through |
| An `in` test, in a scope or a condition, after that | candidates | 1 per candidate (a lookup); 1 per 256 characters of a scope's target over 256 |
| `==` in a scope or a condition, `contains`, an argument of a predicate, a pinned field | members, fields and characters, as far as the two agree in length | 1 per set member and record field on both sides; 1 per 256 characters of a string or id over 256 |
| Making a key of a value: `==`, `containsAll` and `containsAny` of sets of more than 8, removing duplicate rows | members, fields and characters | 1 per set member and record field; 1 per 64 characters of a text over 256 |
| Putting the keys of a set's members or a record's fields in one order, when a set or record is itself a member of a set that is compared through keys | characters of key | 1 per 256 characters of key, times log2 of the number of keys |
| `like` | characters of the pattern and the text | 1 per 256 characters of both (its two ends are compared outright), and 1 per 32 characters a search between two wildcards reads |
| An extension constructor (`decimal`, `ip`, `datetime`, `duration`) | characters of its argument, which the validator requires to be a literal | 1 per 32 characters of an argument over 256 |
| A provider call that evaluation reaches | constant | part of the node |

What is in proportion to an event and not charged is done a fixed number of times
for each event or evaluation, and is bounded by the limits on one event:

| Work | Cost in the size of what it reads | Done |
|---|---|---|
| Copying the event, checking it against the schemas, comparing its pinned fields with the request | the event | once an event; the checks of the request and its entities, once an evaluation |
| The partition key | the pinned fields, at most 4,096 characters of key | once an event |
| The policy index: which policies' scopes can match | characters of the principal's and the resource's type and id | one key for each, once an evaluation |
| The values a temporal condition reads off the request | fields of the context and of the principal and resource; the values are not copied | once an evaluation |
| A bucket key of a history index | at most 256 characters of each value; a longer one is compared by the loop, charged as `==` | once an event for each index; once for each lookup, part of its node |
| The arguments of provider calls | the distinct arguments the policies write, each read through once | once a decision for each, however many calls and policies hold it |

Notes on three of the rows:

- **The entity hierarchy.** The first `in` asked of an entity in a decision walks
  the hierarchy above it once, each entity visited once, and keeps the set for
  the rest of the decision. Every later `in` is a lookup. So 10,000 policies
  `permit (principal in Group::"role<i>", ...)` and a principal in 1,000 groups
  cost 21,000 steps and not 10,000,000. An entity the request did not supply is
  in itself and in nothing else.
- **`like`** cuts the pattern at its wildcards and finds the pieces left to right
  by Knuth-Morris-Pratt search, so a match reads the text about once whatever the
  pattern.
- **Long keys in tables.** V8 in Node 22 and 24 hashes a string of more than
  16,383 characters by its length alone. Tables an event can fill with such keys
  cut them into pieces that are hashed by content (`src/text-map.ts`).

A new operator, or a new place for a value, needs a row in the table, a case in
`bench/lib/long-values.ts` (which `test/long-values.test.ts` holds to a time
bound) and a worst case in `bench/lib/budget-worst.ts`.

### Choosing the default

The default has to end the worst decision in well under a second and admit what
people run.

**The worst decision.** `node --expose-gc bench/run.ts --only probe-budget-worst`
builds, for each kind of charge, a decision that spends the whole budget on it
under the default options. The slowest kinds, on a busy 12-thread machine:

| What the budget is spent on | Median time to the deny | Slowest |
|---|---:|---:|
| Rows collected by rescanning a full key: four `count_within` over 24h, `incremental: false` | 177 to 253 ms | 369 ms |
| A policy that ends in an error: 20,000 policies, each an integer overflow | 162 to 192 ms | 276 ms |
| `like`, a search between two wildcards | 120 to 150 ms | 187 ms |
| Events read across a long key: three nested 24h windows, from the index | 56 to 174 ms | 217 ms |
| Rows collected from the index: eight counts of distinct values over 24h | 91 to 140 ms | 200 ms |

So under the default options the worst decision measured takes 0.16 to 0.19
seconds at the median and 0.28 for the slowest single one. With
`incremental: false`, or through Postgres with `cache: false`, it takes 0.18 to
0.25 and 0.37. A step costs between 1 and 510 ns, and no kind of work is far above
the rest. [performance.md](performance.md) has every kind.

Time to the deny grows with the budget, and with the key where a decision reads
events: raising `stepBudget`, `maxWindowBytes` or `historyLimit` raises these
figures.

**What the default admits.** The largest decision in the reference corpora takes
252 steps rescanning and 212 incrementally.

| Workload | Steps | Verdict |
|---|---:|---|
| One permit and one indexed rule, any size of key | 4 or 5 | decided |
| 1,000 policies `principal in Group::"..."`, a principal in 20 groups | 2,020 | decided |
| 20,000 such policies, 25 groups | 40,025 | decided |
| One count of distinct values over 24h on a full default key (30,219 events), from the index | 151,100 | decided |
| One `count_within` over 24h on that key, `incremental: false` | 241,850 | decided |
| A set of 200 strings compared with the set of each of 1,000 events | 401,005 | decided |
| A set of 300 strings, 1,000 events | 601,005 | **denied** |

Rules of thumb:

- A rule that compares a set-valued field with every event of its window costs two
  steps a member an event. It runs out where members times events passes 250,000.
- An aggregate that is not read off the index costs 5 steps for each matching
  event of its window, and 8 by rescanning. Three or four of them over a full
  default key on one request run out. Count the `enumerating` conditions in
  `engine.plan()`.

A lower default would end the worst decision sooner and deny those rules at a
fraction of their size. A deployment that means to run them raises `stepBudget`.

### How large a window the default budget allows

Steps for one decision on a key of 99,800 events of about 2,470 bytes each, just
under the default `historyLimit`. Holding that many needs `maxWindowBytes` raised:
at the default 64 MiB such a key is full at 27,744.

| Rule, with one permit | From the index | Rescanning |
|---|---:|---:|
| `formerly within` one predicate | 4 | 199,610 |
| `count_within` (over an hour) | 4 | 107,853 |
| `sum_within` (over a day) | 4 | 549,001 (denied) |
| `!P since within A` | 5 | 199,635 |
| all four together | 14 | 756,848 (denied) |
| a `partial` plan: `formerly within` over five negated predicates, never satisfied | 848,436 (denied) | 948,272 (denied) |

- **An `indexed` plan does not run out** at any window size.
- **Rescanning** costs about 1 step per event once per decision, plus 0.1 to 4.5
  per event per rule. The `sum_within` over a day runs out at about 91,000 events,
  and the four rules together at about 66,000.
- **A loop without a driver** (`partial`) walks its window in both evaluators, at
  one step per event plus one per condition node evaluated there. The example runs
  out at about 58,800 events.

At the default `maxWindowBytes` a key of events of this size stops below all three
figures. This section matters to a deployment that raises that limit, and to one
that rescans: `incremental: false`, a store that keeps no index, or Postgres with
`cache: false`. If you rescan large keys on purpose, raise `stepBudget`, knowing
that it is also the bound on how long a hostile history can keep a decision busy,
or lower `historyLimit` to what the budget covers.

## The in-memory store

`MemoryStore` keeps each key's indexes beside its events. An index is built the
first time an engine asks for it on a key, in one pass over the key's live events,
and maintained on every append and eviction after that.

Engines with different policies can share one store: each gets the index its own
policies need. A key keeps at most two indexes, and drops one that nobody has
asked for during the last 64 appends to the key (or as many as the key holds
events, if more). An index counts against the store's `maxBytes`. One that does
not fit is used for the decision that needed it and not kept; until the store
tries again, 64 appends later, that key's decisions rescan.

## The Postgres window cache

Without the cache, every decision reads its key's live events from the database,
decodes them and rescans them. With it, the default, each process keeps the
decoded window and its index for the keys it decided on recently, and reads the
events only when that copy is missing or out of date.
[stores.md](stores.md#window-cache) has the options and bounds.

**What is cached.** A key's decoded events and the index over them, and nothing
else. Everything else a decision or refusal depends on is read from the key's row,
under the key's lock, in every call: its open gap, its clock, its event and byte
counts against `historyLimit` and `maxWindowBytes`, and the store-wide gap. An
idempotent replay is answered from the stored row and leaves the cache alone.

**Why a cached window can be used.** It is checked inside the transaction against
state that every writer maintains:

- `keys.gen`, a random UUID replaced by every committed write to the key's events,
  including a `prune()` that deletes some;
- `meta.epoch`, a random UUID for the whole store, replaced by
  `invalidateCaches()` and by binding the store to a changed event schema.

The statement that stamps an event sets a new `gen` and returns the previous one
and the epoch. A cached window is used only if, with the lock held, the epoch and
the key's row are the ones it was built from, the row's previous `gen` is the
cached one, the new sequence number is the cached one plus one, as many events
and bytes have just expired in the database as expire from the cached window, and
the row's counts equal what the window then holds. Otherwise it is discarded and
the window is read from the database.

Because `gen` is random and replaced by every write, a match means that no other
engine, process or `prune()` has committed a write to the key since, and the lock
means none can while the transaction runs. An entry is taken out of the cache while
a transaction works on it and put back only after that transaction's COMMIT is
confirmed.

| Change to the database | Noticed? |
|---|---|
| Another engine or process records an event on the key, or prunes it | yes: new `gen` |
| The key's row is deleted and recreated, or the tables are truncated | yes: another row id and `gen`, or no row |
| The database is restored from a backup | yes, for every key written to since the backup; for the others the cached window is still true |
| Events are deleted by hand and `keys.live` or `keys.bytes` corrected to match | yes: the counts differ |
| `invalidateCaches()` from any engine | yes: new epoch |
| **Event rows are edited or deleted by hand while the key's row is left as it was** | **no** |

After any change to the tables by hand, call `await engine.invalidateCaches()`
once from any engine on the store, or restart every process, or run with
`cache: false`.

## Providers

A decision that waits for providers is evaluated several times, as a pure function
of the window as of its event, the event, and the results so far. The index is
updated once, when the event is appended. A waiting decision keeps its own copy of
the window and the position of its event in the index; positions are absolute, so
it reads the index as of that position whatever was appended since. If events of
its window have been evicted from the index meanwhile, it rescans its copy.

## Limits

- **An index is built on first use.** The first decision on a key by an engine
  with a new policy set, and the first after a Postgres cache miss, pays one pass
  over the key's live events (and, for Postgres, the read and decode).
- **A Postgres key that several processes write to gets little from the cache**:
  each write by one makes the others' copies stale. Route a key's traffic to one
  process where you can.
- **A count of distinct values, or a sum over them, is not incremental**
  (`enumerating`): it reads every matching event of its window on every decision.
- **Loops without a driver, and lookups by values that are not keyable, walk their
  window.** They are bounded by the step budget like everything else.
- **A step that reads a stored event costs more on a long key**, up to 1.8 times at
  the sizes the default limits allow and about 2.5 times at 140,000 events, because
  the events no longer fit the processor's caches. The budget bounds steps, not
  time.
- **Without an index the default budget denies decisions over large windows**
  ([figures](#how-large-a-window-the-default-budget-allows)).
- **The eviction check is cheap, not complete**: it does not notice every way a
  store could evict the wrong event.
