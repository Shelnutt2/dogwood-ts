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
plan.summary;      // { conditions: 5, indexed: 5, enumerating: 0, partial: 0, rescan: 0 }
plan.conditions;   // one entry per temporal block: policy, clause, block, mode, reason, operators
plan.indexes;      // what is kept per partition key
plan.policies;     // { total, byAction, anyAction }
```

`mode` is one of:

- `indexed`: no loop over history visits more than an index names, and none
  has to visit all of it. A loop that looks something up (`access: 'seek'`)
  takes the events its index names newest first and stops at the first that
  satisfies it: one event in the usual case, all of them in its window when
  none does. A `count_within` or `sum_within` is read off the index
  (`range-count`, `prefix-sum`) without visiting events.
- `enumerating`: the same, except that a count or a sum which is not one of
  those two collects a row from every event its loops visit, on every
  decision (`access: 'enumerate'`, with a `note`). That is a count of
  distinct values (`count_distinct_within`, or any `count for (x: T). where
  (...)` without a timepoint binder) and a sum over distinct rows. Its cost
  is proportional to the matching events its window holds, and each row is
  charged to the budget (below): on a key of 99,000 events, one a second, a
  count of distinct documents takes 0.3 ms over a minute (305 steps), 9 ms
  over an hour (18,005 steps) and 145 ms over a day (432,005 steps, 86% of
  the default budget). A count of calls over the same windows takes 0.03 to
  0.04 ms and 4 steps.
- `partial`: evaluated by the incremental evaluator, but at least one loop
  walks its whole window; `reason` says how many and why, and `operators` has
  `access: 'scan'` with a `note` for each.
- `rescan`: evaluated by the rescanning evaluator; `reason` says why.

Over the reference corpora and the documentation examples (986 temporal
conditions; `node test/incremental/equivalence.ts --corpora` prints this):
785 are `indexed`, 189 are `enumerating` (129 counts of distinct values, 60
sums over distinct rows), 12 are `partial`, none is `rescan`. (Before
`enumerating` was told apart, the 189 were reported as `indexed`, which by
its old meaning they were: 974.) The 12:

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
error reads `policy N: evaluation step budget exceeded` and whose `code` is
`'step-budget'`. (The text said "temporal evaluation budget" before it was
known that a decision with no temporal condition can run out too; the code is
what to branch on, and has not changed.) The exception is the engine's one
class for a limit reached, `EngineLimitError` (`src/errors.ts`), with that
code: running out of steps is told from an error in a policy by class, never
by message, and it is never one of the errors `onPolicyError: 'skip'` may
skip. A limit also ends the decision where it is met: the policies after that
one are not considered (each would only fail the same way), and `errors`
names the one policy.

The step budget is the one bound on the work of evaluating a decision. The
other limits bound something else, and stay separate for that reason:

- `hierarchy-budget` (1,000,000 steps along a hierarchy, fixed:
  `MAX_HIERARCHY_STEPS` in `src/errors.ts`) is a backstop inside the walk
  itself. During a decision every edge is also a step, so under the default
  step budget the walk runs out of steps first; the fixed limit is what stops
  a walk made with no budget (a caller of `isIn` outside a decision) or under
  a `stepBudget` raised above it. The same number bounds the hierarchies of
  the schema at load (below).
- The bounds on one event (100,000 values, 16 Mi characters, 128 levels,
  `maxEventBytes`), on one key (`historyLimit`, `maxWindowBytes`), on macro
  expansion and on the `processAsync` queue bound the size of what is taken
  in, before evaluation. Work that is proportional to those and is not
  evaluation (copying an event, reading and decoding a key's window from
  Postgres, building a key's index on first use) is bounded by them and is
  not charged in steps.

A step is a unit of work that takes a small, bounded time whatever the events
hold. That rests on one rule. Whoever sends an event chooses how long its
strings are, how large its sets, how many its parents and tags; so **work in
proportion to a size the event chose is either done once a decision for each
distinct value, or charged by that size**. An operation that reads such a value
each time it is asked and charges a step for it is a way around the budget,
however cheap it looks on an ordinary event: reading an entity built its uid
from its id each time (security review G-41), and 20,000 policies that read a
principal with an id of 300,000 characters took 23 seconds, within the budget.

What is charged (`src/budget.ts`):

| Work | Cost in the size of what it reads | Steps |
|---|---|---|
| A condition node evaluated at a timepoint, in either temporal evaluator | constant | 1 |
| An event a loop looks at and finds outside its window (windows with timestamps out of order only; an ordered window is bounded by binary search and the loop stops at its edge) | constant | 1 |
| Finding out whether a window's timestamps are in order, when the store's index does not already know (rescanning only) | events | 1 per event, once per decision |
| Copying the variable bindings, beyond 8 of them (rescanning only) | bindings; the values are not copied | 1 per 8 bindings |
| A Cedar expression node | constant | 1 |
| A policy considered for the request | constant | 1 |
| A row a predicate yields where rows are collected: under a quantifier, at the anchor of a `since`, in a count or a sum that is not read off the index (built, merged, projected and keyed to drop duplicates: 1.5 to 3 microseconds). Either evaluator | constant, and its key as below | 4, on top of the node |
| A policy whose evaluation ends in an error (raised, caught and reported: 5 to 15 microseconds whatever the policy) | constant | 32 |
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

What is in proportion to an event and not charged is done a fixed number of
times for each event or decision, and is bounded by the limits on one event:

| Work | Cost in the size of what it reads | Done |
|---|---|---|
| Copying the event, checking it against the schemas, comparing its pinned fields with the request | the event | once an event; the checks of the request and its entities, once an evaluation |
| The partition key | the pinned fields; a key is at most 4,096 characters (`MAX_KEY_LENGTH`), and an event whose key would be longer is refused | once an event |
| The policy index: which policies' scopes can match | characters of the principal's and the resource's type and id | one key for each, once an evaluation |
| The values a temporal condition reads off the request (`requestEnv`) | fields of the context and of the principal and resource; the values are not copied | once an evaluation |
| A bucket key of a history index | at most 256 characters of each value; an event with a longer one is not in the bucket, and the loop compares it, charged as `==` | once an event for each index; once for each lookup, part of its node |
| The arguments of provider calls | the distinct arguments the policies write, each read through once | once a decision for each, however many calls and policies hold it (`ProviderRun` in `src/providers.ts`) |

(An evaluation is a whole decision, except that one which waits for providers
is evaluated again as their results arrive.) What a provider does when it is
called is its own, bounded by its time budget and not by steps: it is called
once for each distinct list of arguments.

Set equality, `containsAll` and `containsAny` are linear in the sizes of the
sets (members are hashed by a canonical key; sets of 8 or fewer are compared
directly), and are charged per member either way. That a lookup does not
depend on the other keys of its table needs care with long ones: V8 in Node
22 and 24 hashes a string of more than 16,383 characters by its length alone,
so looking one up in a `Set` of 200 that differ only at their ends compares it
with each of them (117 microseconds at 16,384 characters, where it is 1.2 at
16,383; Node 26 does not do this). Tables an event can fill with such keys cut
them into pieces that are hashed by their content (`src/text-map.ts`, with the
measurements).

test/long-values.test.ts holds every one of these to it: a long value in each
place an event can have one, under each operator that reads one, hundreds of
reads to a decision, against a bound on processor time made of a constant and
the steps charged. `bench/lib/long-values.ts` makes the cases, and the
`probe-budget-worst` benchmark reports the same ones. A new operator, or a new
place for a value, is a line there.

**The entity hierarchy.** Cedar works out, for every entity of a request,
everything it is a descendant of before it evaluates a policy, and `in` is
then a lookup. The engine does the same on demand (`Hierarchy` in
`src/cedar.ts`): the first `in` asked of an entity in a decision walks the
hierarchy above it once (iteratively, each entity visited once, so a cycle
ends the walk and no number of parents overflows the stack), keeps the set
for the rest of the decision, and answers every later `in` on that entity
from it. Everything else that is known of an entity is found the same way: by
the object that names it, whose uid is built once (the rule above), so an
attribute read costs the same whatever the length of the id. The scope checks in front of the policies and the `in` of a
condition share the one memo, and so do action groups (an action's parents
come from the schema, an entity's from the request). An entity the request
did not supply is in itself and in nothing else, as before. So 10,000
policies `permit (principal in Group::"role<i>", ...)` and a principal in
1,000 groups cost 10,000 steps for the policies, 10,000 for the lookups and
1,000 for the edges, not 10,000,000. (Before this the walk was made again for
every policy and charged two steps: security review G-29.)

The schema's own hierarchies (entity types and action groups) are followed by
the same scheme at load: the members of a type or group are worked out when a
scope or the type checker first names it and kept, and one schema may take
`MAX_HIERARCHY_STEPS` steps in all (`descendantsIn` in `src/cedar-schema.ts`).
A memo cannot make this cheaper than the sets are large: a chain of 1,450
action groups with every group named in a scope is 1,050,525 members to
list, whoever lists them, and is refused (audit row `cedar-schema-117`).

**`like`.** The matcher cuts the pattern at its wildcards and finds the
pieces left to right, each by a Knuth-Morris-Pratt search, so a match reads
the text about once whatever the pattern (`likeMatcher` in `src/values.ts`).
A search reads a character in 5 to 15 ns, where comparing two strings
outright takes a small fraction of one, which is why a search is charged at
32 characters a step and a comparison at 256.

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
3,500 steps at 1,000 events and a hundred times that at 100,000. (A `since`
that finds an anchor takes 4 more for the anchor's row.)

Each evaluation gets a fresh budget. A decision that waits for providers is
evaluated again as results arrive, and each of those evaluations is bounded by
the budget on its own.

### Choosing the default

The default has to make the worst decision end in well under a second, and
has to admit what people run.

**The worst decision.** `probe-budget-worst` of the benchmark suite
(`node --expose-gc bench/run.ts --only probe-budget-worst`,
`bench/lib/budget-worst.ts`) builds, for each row of the table above, one
decision that spends the whole budget on that row under the default options,
and times it. The long-key cases fill one key as far as the default limits
let it grow: with these events that is 30,283, where `maxWindowBytes` (64
MiB) stops it well before `historyLimit` (100,000). Median of 15 decisions in
each of three runs, and the slowest single decision of the 45, on the
development machine (12 threads, and not quiet: load average 8 to 14):

| What the budget is spent on | Time to the deny | Slowest | Per step |
|---|---:|---:|---:|
| Rows collected by rescanning: four `count_within` over 24h on a key of 30,219 events, `incremental: false` | 177 to 253 ms | 369 ms | 355 to 505 ns |
| Rows collected by rescanning: four counts of distinct values over 24h on that key, `incremental: false` | 163 to 202 ms | 251 ms | 325 to 405 ns |
| A policy that ends in an error: 20,000 policies, each an integer overflow | 162 to 192 ms | 276 ms | 325 to 385 ns |
| `like`, a search between two wildcards: 40 policies `like "*x…xy*"` (1,000 x) against 500 runs of 999 x and a z | 120 to 150 ms | 187 ms | 240 to 300 ns |
| Events read across a long key: three nested 24h windows over logins from seven devices, from the index, on that key | 56 to 174 ms | 217 ms | 115 to 345 ns |
| Rows collected from the index: eight counts of distinct values over 24h on that key | 91 to 140 ms | 200 ms | 180 to 280 ns |
| Hierarchy and scopes: 70,000 policies `principal in Group::"g0"` with a condition, a principal with 15,000 parents | 99 to 130 ms | 231 ms | 195 to 260 ns |
| Cedar expression nodes: 1,000 policies, each 24 clauses summing 25 terms | 100 to 121 ms | 136 ms | 200 to 240 ns |
| Policies considered: 600,000 policies with no condition | 95 to 105 ms | 132 ms | 190 to 210 ns |
| Set equality: 40 policies, each `==` of two sets of 10,000 strings | 79 to 91 ms | 116 ms | 160 to 180 ns |
| Events read across a long key: the same three nested windows, rescanning | 49 to 80 ms | 103 ms | 100 to 160 ns |
| Set members: 40 policies, each `containsAll` over two sets of 10,000 strings | 58 to 79 ms | 104 ms | 115 to 155 ns |
| Hierarchy, many entities: 400 policies, each asking `in` of another group of a chain of 5,000 | 67 to 76 ms | 105 ms | 135 to 150 ns |
| Values in a temporal condition: a set of 600 strings compared with the set of each of 1,000 events | 53 to 70 ms | 74 ms | 105 to 140 ns |
| Sets of sets, whose keys are ordered: 150 policies, each `==` of two sets of 10 sets of 180 strings sharing 120 characters | 54 to 58 ms | 68 ms | 110 to 115 ns |
| Long strings: 1,000 policies, each `==` of two equal strings of 240,000 characters | 4 to 5 ms | 9 ms | 8 to 10 ns |
| `like`, the two ends only: 400 policies `like "*a…ab"` against 500,000 a | 1 to 2 ms | 5 ms | 3 to 4 ns |

**Under the default options the worst decision measured takes 0.16 to 0.19
seconds at the median and 0.28 for the slowest single one** (policies that
end in errors); with `incremental: false`, or through the Postgres store
with `cache: false`, 0.18 to 0.25 seconds and 0.37 (aggregates that collect a
row from every event of a full key). A step costs between 1 and 510 ns; no
row is far above the rest, which is the property the budget needs (before
the second security pass an `in` against 15,000 parents cost a step for
7,500 edges, and the same budget let one decision run for 35 seconds; before
rows were charged, a `count_within` over a day took a step for 1.1
microseconds of rescanning).

**Long values.** The same probe, in the same three runs, decides requests
that carry a value of 300,000 characters, or up to a hundred of 16,384,
against policies that read it, a thousand of them in most cases. "Before" is
processor time on the tree before G-41 was fixed, with 400 policies where
this has 1,000:

| What reads the long value | Median time | Per step | Before |
|---|---:|---:|---:|
| An entity with a long id: an attribute, `has`, `hasTag`, `in`, `is ... in` | 3 to 8 ms, decided | | 515 to 1,086 ms, decided |
| `==` of two long strings or ids, `contains`, the two ends of a `like` | 1 to 7 ms, denied for budget | 1 to 14 ns | 2 to 10 ms |
| Keys of long strings: `==` of nine records that hold one, `containsAll` of nine, sets of 60 to 100 | 46 to 92 ms, denied for budget | 92 to 184 ns | 117 to 655 ms |
| The same where JSON would escape every character | 101 to 115 ms, denied for budget | 201 to 230 ns | 12.0 s |
| 1,000 long values in history, counted apart: from the index, and rescanning | 50 to 53 ms, and 90 to 99 ms, denied for budget | 99 to 107 ns, and 179 to 197 ns | 4.8 and 4.6 s, allowed |
| A provider's argument: one call, or a call a policy | 2 to 11 ms, decided | | 0.55 to 23.6 s |

None of them is slower than the worst decisions of the table above. What an
entity's row takes is mostly what is done once: copying and checking an event
with such an id. The most such work measured is 23 to 26 ms, for an id of
150,000 characters each of which JSON has to escape.

The first table had lower figures before (0.13 to 0.14 seconds at the median
under the default options, and 0.16 to 0.17 rescanning). They were taken on a
quieter machine, at a load average of 2 to 4. The tree from before G-41 was
fixed, run in turn with this one, took 152 to 174 ms for policies that end in
errors and 190 to 279 ms for the rescanned counts, so the difference there is
the machine. Two rows are slower than on that tree by more than the runs
vary among themselves: values in a temporal condition (44 to 56 ms there) and,
less clearly, set equality (62 to 87 ms there).

A key stops at about 30,000 of these events because an event is counted at
the heap it holds (docs/stores.md). A deployment that raises `maxWindowBytes`
and `historyLimit` gets longer keys, and with them longer decisions: the
per-event rows above grow with the key until the budget ends them, which for
the rescanned counts is at about 62,000 events for one rule.

**A long key makes a step slower, by less than it did.** The steps are the
same, and nothing is done before the first charge (the same decision under
`stepBudget: 1` is denied in 0.04 ms at 3,000 and at 30,000 events). What
changes is where the events are: at 3,000 events the 430 that a loop of the
nested windows reads stay in the processor's caches; at 30,000 each read of
a stored event is several cache and TLB misses (the event, its map of logged
fields, the record inside it). Until stored events became instances of a
class (`StoredEvent` in `src/snapshot.ts`; they were objects without a
prototype, which V8 keeps as hash tables, so that every `ev.ts` and
`ev.logged` was a hash lookup), that cost several times more. Nested windows
over seven devices, time to the budget deny, median of five decisions, three
runs each, the two trees alternated at a load average of 2 to 2.5
(`maxWindowBytes` and `historyLimit` raised for the sizes above the
default):

| Events on the key | From the index, before | From the index, now | Rescanning, before | Rescanning, now |
|---:|---:|---:|---:|---:|
| 3,000 | 40 to 43 ms | 32 to 34 ms | 50 to 52 ms | 43 to 46 ms |
| 30,000 | 75 to 97 ms | 46 to 60 ms | 50 to 52 ms | 42 to 43 ms |
| 140,000 | 105 to 111 ms | 83 to 86 ms | 48 to 52 ms | 33 to 36 ms |

(The benchmark suite reported this first, as 89 ms at 3,000 events and 242
ms at 30,000 from the index: `docs/performance.md`, "Open", 4. Measured here
before the rebase at a load average of 4 to 21 it was 92 to 97 ms and 190 to
290 ms: these decisions are also among the most sensitive to what else the
machine is doing.) The index still reads events from all over a long key, so
its deny takes 1.4 to 1.8 times as long at 30,000 events as at 3,000, and
about 2.5 times at 140,000, which the defaults do not reach; the rescanning
evaluator reads every event of the key in order, which the processor
predicts, and takes no longer on a longer key.

Work before any step is charged is bounded by the limits on one event and is
small beside that: admitting, copying and checking the largest events the
bounds allow (a chain of 5,500 groups, a principal with 5,000 supplied
parents, two sets of 24,000 strings) takes 2 to 13 ms at the median and 37
ms at the slowest.

**What it admits** (the second table of the same probe; steps for one
decision under the default budget, found by lowering `stepBudget` until the
decision is denied):

| Workload | Steps | Of the budget | Time | Verdict |
|---|---:|---:|---:|---|
| 1,000 policies `permit (principal in Group::"role<i>", …)`, a principal in 20 groups | 2,020 | 0.4% | 0.3 to 0.5 ms | decided |
| 5,000 such policies, 20 groups | 10,020 | 2.0% | 0.4 ms | decided |
| 5,000 policies, 100 groups | 10,100 | 2.0% | 0.5 ms | decided |
| 10,000 policies, 50 groups | 20,050 | 4.0% | 0.9 ms | decided |
| 20,000 policies, 25 groups | 40,025 | 8.0% | 2.0 to 2.3 ms | decided |
| 2,000 policies, 250 groups | 4,250 | 0.8% | 0.4 to 0.5 ms | decided |
| 10,000 policies, 1,000 groups | 21,000 | 4.2% | 1.7 to 4.7 ms | decided |
| A set of 200 strings compared with the set of each of 1,000 events | 401,005 | 80% | 29 to 30 ms | decided |
| A set of 1,000 strings, 200 events | 400,205 | 80% | 29 to 30 ms | decided |
| A set of 300 strings, 1,000 events | over 500,000 (601,005) | over | 39 to 41 ms | **denied**, `step-budget` |
| A set of 1,500 strings, 200 events | over 500,000 (600,205) | over | 37 to 40 ms | **denied**, `step-budget` |
| One count of distinct values over 24h on a key as long as the defaults allow (30,219 events), from the index | 151,100 | 30% | 26 to 28 ms | decided |
| One `count_within` over 24h on that key, `incremental: false` | 241,850 | 48% | 73 to 79 ms | decided |

(The times are the median of 15 decisions on one engine; the first decision
of an engine takes 1 to 11 ms for the role-based sets. The two step counts
in brackets are from counting the charges directly, before this table moved
into the benchmark suite, which reaches the engine through its public
options only.)

Role-based policy sets, which the default denied before the hierarchy was
remembered (security review G-39), take a few percent of it. A rule that
compares a set-valued field with every event of its window costs two steps a
member an event, and runs out where members times events passes 250,000: that
is the budget doing what it is for, and a deployment that means to do it
raises `stepBudget`. An aggregate that is not read off the index costs 5
steps for each matching event of its window from the index and 8 by
rescanning, so one such rule over a full default key takes a third to a half
of the budget, and three or four of them on one request run out: the
`enumerating` conditions of `engine.plan()` are the ones to count.

Time to the deny grows with the budget. At `stepBudget: 1000000`, when that
was last measured (before stored events had a fixed layout and before the
present limits), the two set-valued rules above were decided in 49 and 46 ms,
and the worst decision that does not read a long key took 0.27 seconds
against 0.17 at the default.

The default stays at 500,000. The largest decision in the reference corpora
takes 252 steps rescanning and 212 incrementally
(`test/incremental/equivalence.ts --corpora` prints both and fails if either
comes within a factor of 10 of the default).

The proposed target "budget exhausted: a deny within 50 ms" is **not met**:
decisions built to exhaust the default budget are denied after 1 to 171 ms
at the median (208 ms for the slowest single one), and the benchmark suite
measures them again on every run (`probe-budget-worst`, `probe-step-budget`;
[docs/performance.md](performance.md) has the current figures). A budget of
about 150,000 steps would meet it, and would deny the set-valued rules above
at a third of their size, one count of distinct values over a full default
key, and one rescanned `count_within` over a day at about 19,000 events. The
default stays at 500,000: lowering it would meet the target at the price of
those and of the windows in the next section.

### How large a window the default budget allows

Measured on one key of 99,800 events (just under the default
`historyLimit`), one permit and the rule named, steps for one decision.
Holding that many needs `maxWindowBytes` raised: sizes are estimates of heap
([docs/stores.md](stores.md#what-an-event-is-counted-at)), these events count
at about 2,470 bytes each, and at the default 64 MiB a key of them is full at
27,744.

| Rule | From the index | Rescanning |
|---|---:|---:|
| `formerly within` one predicate | 4 | 199,610 |
| `count_within` (over an hour) | 4 | 107,853 |
| `sum_within` (over a day) | 4 | 549,001 (denied at 500,000) |
| `!P since within A` | 5 | 199,635 |
| all four together | 14 | 756,848 (denied at 500,000) |
| a `partial` plan: `formerly within` over five negated predicates, never satisfied | 848,436 (denied at 500,000) | 948,272 (denied at 500,000) |

So:

- **With an index a key at the default `historyLimit` is nowhere near the
  budget**: 14 steps of 500,000 for the four rules together, whatever the
  size of the key. There is no window size at which an indexed plan runs out.
- **Rescanning costs about 1 step per event once per decision** (finding out
  whether the window is in time order) **plus 0.1 to 4.5 per event per rule**
  (`count_within` over an hour 0.08, `formerly` and `since` 1.0,
  `sum_within` over a day 4.5: an aggregate collects a row from every
  matching event of its window, and a row is 5 steps). `formerly`, `since`
  and a count over a short window fit the default budget at any size a key
  can have by default; the `sum_within` over a day (5.5 steps per event)
  runs out at about **91,000 events**, and the four together (7.6 steps per
  event) at about **66,000**, both inside the default `historyLimit`.
  (Before rows were charged these were 349,349 and 557,072 steps: the work
  was the same and took 0.3 and 0.6 seconds.)
- **A loop the planner could not give a driver** (`partial` in the plan
  report) walks its window in both evaluators and costs one step per event
  plus one per condition node evaluated there. The example above (8.5 steps
  per event) runs out at about **58,800 events**. How many steps a loop takes
  per event depends on the condition inside it; `engine.plan()` says which
  conditions have such a loop.

Under the default `maxWindowBytes` a key of events of this size stops at
27,744, below each of those three figures: on a key of 27,700 the
`sum_within` takes 152,443 steps rescanning, the four rules together 210,412,
and the `partial` example 235,582 (263,317 rescanning). The figures in bold
are reached by a deployment that raises `maxWindowBytes`, which is then also
raising what a rescan can cost.

The deny in each case is recorded and reads `policy N: evaluation step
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
- `test/long-values.test.ts`: a long value in every place an event can hold
  one, read many times by every operator, each decided within a bound; and
  that an entity known by the object that names it is still its type and id.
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

In assert mode every decision is reached both ways and a difference is a deny
whose error begins `INCREMENTAL EVALUATION MISMATCH`. It costs a rescan per
decision. It is a switch for this repository's tests and nothing else:

    NODE_OPTIONS="--import=$PWD/test/assert-incremental.ts" npm test
    node --import ./test/assert-incremental.ts test/conformance.ts "$DOGWOOD_REPO"

`test/assert-incremental.ts` turns it on through
`src/internal/assert-incremental.ts`, which the published package replaces
with a stub that is always off (`scripts/dist-stubs.mjs`), so there is nothing
to turn on there. The engine reads no environment variable, this one
included: `DOGWOOD_ASSERT_INCREMENTAL`, which an earlier version read when it
was imported, does nothing now (security review G-39). `npm test`, the
conformance run, the differentials and the equivalence runs pass in assert
mode.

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
| The worst decisions under the default options, and the workloads the default budget admits (`--only worst`, `--only admits`) | `probe-budget-worst` |
| Postgres, one key and concurrent writers, cache on and off | `postgres-*` |

### After the second security pass

The hierarchy memo, the own-property reads and the new charges were measured
against the commit they were built on, alternating the two builds on the
same machine (load average 6 to 21):

| Row | Before | After |
|---|---|---|
| In memory, 100,000 events, four rules, indexed (three runs each) | p50 0.031 to 0.049 ms, p99 0.044 to 0.110 ms | p50 0.036 to 0.052 ms, p99 0.081 to 0.155 ms |
| Postgres, 10,000 events, cache on (seven runs each) | p50 0.57 to 0.97 ms, median 0.70 | p50 0.58 to 0.94 ms, median 0.70 |
| 1,000 rules, indexed | p50 0.033 to 0.084 ms | p50 0.030 to 0.044 ms |
| 5,000 rules, indexed | p50 0.20 to 0.28 ms | p50 0.17 ms |
| 10,000 rules (no pin), indexed | p50 0.32 to 0.46 ms | p50 0.27 to 0.76 ms |
| One `process` call, one unconditional permit (best of 14 runs of 50,000) | 13.5 microseconds | 14.7 |
| The same with a separation-of-duty rule, indexed | 16.0 to 16.4 | 17.3 to 17.5 |
| 20 policies `principal in Group::"g<i>"`, a principal in 5 groups | 58 to 61 | 25.7 to 25.9 |

The rows of the tables are within each other's spread. The call itself
measured about a microsecond slower (8%); a profile of it shows no single
cause. Scopes that ask `in` are more than twice as fast, since what is above
the principal is worked out once.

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
- **A count of distinct values is not incremental** (`enumerating` in the
  plan report): it reads every matching event of its window on every
  decision. Making it a lookup takes one more structure per index bucket
  (for each value, the position of its newest event, and a tree of counts
  over those positions: the distinct values in a window that ends at the
  newest event are the marked positions inside it), kept by the store beside
  the buckets and dropped with them. It is not built.
- **A step that reads a stored event costs more on a long key** (up to 1.8
  times at the sizes the default limits allow, about 2.5 times at 140,000
  events: see "A long key makes a step slower" under [Choosing the
  default](#choosing-the-default)). The budget bounds steps; the time per
  step also depends on where in memory the events lie.
- **Without an index the default step budget denies decisions over large
  windows** (see [how large a window the default budget
  allows](#how-large-a-window-the-default-budget-allows) for the figures):
  several typical rules rescanned together run out at about 66,000 events on
  a key (more than the default `maxWindowBytes` holds of events of a few
  kilobytes), and a `partial` loop can run out sooner. With the Postgres store
  that is `cache: false`; with the cache on, no key is too large to be cached
  and indexed.
- **Out-of-band edits to event rows** are not noticed by a process that has
  the key cached (see above).
- **The eviction check is cheap, not complete**: it notices an evicted event
  that is not at the head of its buckets, not every way a store could evict
  the wrong event.
- Conditions nested more than 200 deep are rescanned rather than compiled.
