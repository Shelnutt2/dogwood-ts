# Performance

How fast a decision is, how its cost scales, and how to measure it again.

The cost of a decision does not grow with the number of events on its partition
key, with one exception: a condition that counts distinct values, or sums over
them, reads every matching event in its window. All figures are from one shared
desktop machine ([Method and machine](#method-and-machine)); read a single
latency as good to about a factor of two.

Contents: [run it](#run-it) · [history size](#history-size) ·
[rule count](#rule-count) · [policy load](#policy-load) ·
[many keys, threads and streams](#many-keys-threads-and-streams) ·
[Postgres](#postgres) · [memory](#memory) ·
[step budget worst case](#step-budget-worst-case) ·
[the reference](#against-the-reference-implementation) ·
[known slow cases](#known-slow-cases) · [method](#method-and-machine) ·
[the CI check](#the-ci-check)

## Summary

The project's targets, and what is measured against each:

| Target | Measured | Met |
|---|---|---|
| In memory, typical rule set, 1,000,000 events on the key: p50 at most 0.2 ms, p99 at most 2 ms | p50 0.078 ms, p99 0.242 ms; a second run gave 0.105 and 0.480 ms | yes |
| The same with an aggregation-heavy rule set: p50 at most 2 ms, p99 at most 10 ms | p50 1.62 ms, p99 7.67 ms. Its distinct counts look back at most an hour; one over a day is slower ([Known slow cases](#known-slow-cases)) | yes |
| 10,000 rules, for sets the reference accepts: p99 at most 10 ms | 0.43 ms with 10 rules in scope of the request, 2.70 ms with 200 | yes |
| 10,000 rules, for sets the reference accepts: load at most 2 s | 0.59 to 1.2 s, over 10 to 1,000 actions | yes |
| Postgres, local database, 4 calls in flight over many keys: p99 at most 25 ms | 7.0 ms, on a test cluster whose commits do not wait for a disk | yes, without durable commits |
| Step budget exhausted: denied within 300 ms, default evaluator | 276 ms for the slowest decision measured | yes |
| The same, rescanning evaluator (`incremental: false`; Postgres with `cache: false`) | 369 ms for the slowest decision measured; 177 to 253 ms at the median of the same case | **no** |

## Run it

    npm run bench:quick     # about 90 to 100 seconds: a cut-down pass over the same code paths
    npm run bench           # the full matrix, about 45 minutes
    npm run bench:ci        # the quick pass, then the scaling-shape check CI runs

    node --expose-gc bench/run.ts --list                        # scenario ids
    node --expose-gc bench/run.ts --only history-,rules-        # scenarios whose id contains one of these
    node bench/compare.ts <before.json> <after.json>            # two runs side by side

Each run writes a JSON file and a Markdown summary to `bench/results/`. The
environment variables the suite reads are described at the head of
`bench/run.ts`. A scenario whose prerequisite is missing is reported as skipped,
with the reason.

The Postgres scenarios need a server, and the comparison with the reference
needs its CLI and, optionally, its wasm build:

    export "$(scripts/pg-test-cluster.sh start | tail -1)"
    node --expose-gc bench/run.ts --only postgres
    scripts/pg-test-cluster.sh stop

    DOGWOOD_REPO=../dogwood DOGWOOD_WASM_DIR=<dir of @aws/dogwood-wasm> \
      node --expose-gc bench/run.ts --only reference

## History size

`node --expose-gc bench/run.ts --only history-`

One partition key and ten rules. The typical set has windows of 1 minute to 24
hours. The aggregation-heavy set is counts, sums and counts of distinct values.
Milliseconds per decision, default evaluator:

| Events on the key | Typical p50 | Typical p99 | Aggregation-heavy p50 | Aggregation-heavy p99 | No temporal rule p50 |
|---:|---:|---:|---:|---:|---:|
| 100 | 0.059 | 0.186 | 0.103 | 0.341 | 0.036 |
| 1,000 | 0.064 | 0.199 | 0.306 | 1.542 | 0.038 |
| 10,000 | 0.070 | 0.227 | 1.077 | 3.314 | 0.042 |
| 100,000 | 0.056 | 0.185 | 1.212 | 3.379 | 0.036 |
| 1,000,000 | 0.078 | 0.242 | 1.622 | 7.668 | 0.074 |

- The length of the windows makes no difference to the typical set. With every
  window at one minute, p50 at 1,000,000 events is 0.076 ms; with every window
  covering the whole history it is 0.069 ms.
- The aggregation-heavy set grows until its widest distinct count, an hour, is
  full.
- The slowest single decision at 1,000,000 events took 28.8 ms, one in 2,000:
  the heap is 2.25 GB and a garbage collection sometimes lands on a request.
- Nothing is built on the first decision. The store maintains the indexes as
  events are appended, and the first decision takes under 1 ms at every size.
- **The default limits stop a key long before 1,000,000 events.** The suite
  lifts `historyLimit`, `maxWindowBytes` and the limits of `MemoryStore`. By
  default one key holds 64 MiB, about 27,000 requests of a few fields
  ([what an event is counted at](stores.md#what-an-event-is-counted-at)).

### Without the index

With `incremental: false` (and in the other cases
[incremental.md](incremental.md#when-the-rescanning-evaluator-runs) lists) a
decision walks its key's window. Typical set, p50: 0.26 ms at 100 events, 2.411
ms at 1,000, 24 ms at 10,000, 139 ms at 100,000 and 582 ms at 1,000,000, with
the step budget lifted so that it finishes.

Short windows help but do not make the cost independent of the key, because a
decision with a temporal condition first reads the timestamp of every event on
the key. Ten typical rules over one-minute windows take 1.033 ms on a key of
100,000 events.

## Rule count

`node --expose-gc bench/run.ts --only rules-,probe-rule-limit`

1,000 events on one key. What matters is how many rules are in scope of the
request, not how many are loaded. Milliseconds per decision:

| Rules | Actions | Rules in scope | p50 | p99 |
|---:|---:|---:|---:|---:|
| 10 | 1 | 10 | 0.123 | 0.248 |
| 100 | 10 | 10 | 0.129 | 0.236 |
| 1,000 | 100 | 10 | 0.108 | 0.202 |
| 5,000 | 500 | 10 | 0.140 | 0.269 |
| 10,000 | 1,000 | 10 | 0.141 | 0.428 |
| 10,000 | 50 | 200 | 0.919 | 2.701 |
| 100 | 1 | 100 | 0.603 | 3.550 |
| 1,000 | 1 | 1,000 | 6.464 | 9.277 |

**Large sets of temporal rules under a pinned event schema may not load.** The
reference rewrites every temporal condition when the event schema has a pin
shared by all kinds (the default event schema has one), and allows 1,000,000
nodes for the whole policy text. This package counts the same way, so both
refuse the same sets: for one set of about 200 nodes a rule, 5,000 rules load
and 10,000 are refused with `lowering exceeds the node budget of 1000000`. The
same 10,000 load under an event schema without the pin.

## Policy load

`node --expose-gc bench/run.ts --only probe-load-actions`

Time for `new Engine`, which parses, expands macros, validates, type-checks and
plans:

| Rules | Actions declared | Load |
|---:|---:|---:|
| 10,000 | 10 | 1,163 ms |
| 10,000 | 50 | 1,021 ms |
| 10,000 | 200 | 1,097 ms |
| 10,000 | 500 | 1,112 ms |
| 10,000 | 1,000 | 1,180 ms |
| 10 | 1 | 1.6 ms |
| 10 | 1,000 | 38.3 ms |

This is the median of three runs at a load average of 7 to 9. Another run, with
rules that each name one action, loaded 10,000 in 0.59 s over 10 actions and
0.61 s over 1,000.

Load time follows the number of rules, mostly their parsing, and does not grow
with rules times actions. The exception is a policy whose actions have contexts
that differ in what the policy reads: it is checked once for each different
context.

## Many keys, threads and streams

`node --expose-gc bench/run.ts --only keys-,workers-,stream-`

A decision reads its own key only, so other keys cost nothing. Typical set,
milliseconds per decision:

| Keys | Events per key | p50 | p99 |
|---:|---:|---:|---:|
| 100 | 100 | 0.082 | 0.164 |
| 100 | 1,000 | 0.080 | 0.183 |
| 1,000 | 100 | 0.084 | 0.237 |
| 20,000 | 10 | 0.089 | 0.257 |
| 10,000 | 100 | 0.218 | 0.302 |

The last row is 1,000,000 events in a 2.3 GB heap, where nearly every request
lands on a key not touched since it was loaded.

With one engine per worker thread and nothing shared, throughput is 12,169
decisions a second on one thread, 19,219 on two, 25,561 on four, 33,798 on eight
and 33,645 on twelve. The machine has six cores and was doing other work.

A stream of 1,000,000 events, one in four a decision request, with events
expiring under `max_horizon`:

| Horizon, keys | Events a second | Decision p50 | p99 | Slowest | Peak resident size |
|---|---:|---:|---:|---:|---:|
| 10 minutes, 1 key | 34,375 | 0.044 ms | 0.140 ms | 8.404 ms | 172 MB |
| 1 hour, 1 key | 33,874 | 0.043 ms | 0.137 ms | 11.48 ms | 249 MB |
| 1 hour, 100 keys | 24,870 | 0.061 ms | 0.177 ms | 12.86 ms | 2,514 MB |

## Postgres

`node --expose-gc bench/run.ts --only postgres`

**These figures are a floor, not a prediction.** The server is the throwaway
cluster of `scripts/pg-test-cluster.sh`: PostgreSQL 16.13 on the same machine,
over a unix socket, with `fsync` and `full_page_writes` off. A durable server
adds its commit latency to every call, and a remote one adds a network round
trip for each statement: five for an append or for a decision whose window is in
the cache, six for a decision that reads it.

"Cache" is the default: each process keeps the decoded events and indexes of
recently used keys ([incremental.md](incremental.md#the-postgres-window-cache)).
Without it a decision reads and decodes its key's whole window.

| Scenario | Cache p50 | Cache p99 | Cache, events a second | No cache p50 | No cache p99 |
|---|---:|---:|---:|---:|---:|
| One caller, key of 100 events | 1.019 ms | 2.228 ms | | 6.420 ms | 11.40 ms |
| One caller, 1,000 events | 0.768 ms | 1.315 ms | | 19.67 ms | 30.06 ms |
| One caller, 10,000 events | 0.834 ms | 1.980 ms | | 172.3 ms | 229.8 ms |
| One caller, 100,000 events | 0.872 ms | 2.033 ms | | 1,723 ms | 2,088 ms |
| 64 keys, 1 call in flight | 0.961 ms | 5.746 ms | 1,020 | 2.645 ms | 4.558 ms |
| 64 keys, 4 in flight | 1.276 ms | 7.040 ms | 2,763 | 5.463 ms | 12.52 ms |
| 64 keys, 16 in flight | 4.296 ms | 30.10 ms | 3,096 | 16.61 ms | 37.28 ms |
| 64 keys, 64 in flight | 18.34 ms | 108.4 ms | 2,970 | 63.99 ms | 137.6 ms |
| 64 keys, 16 in flight from 4 processes | 3.509 ms | 31.11 ms | 3,447 | 10.62 ms | 29.06 ms |
| One key, 4 in flight | 4.695 ms | 15.93 ms | 746 | 20.29 ms | 63.87 ms |
| One key, 16 in flight | 15.21 ms | 33.67 ms | 1,043 | 50.17 ms | 108.8 ms |
| One key, 16 in flight from 4 processes | 81.23 ms | 167.9 ms | 233 | 86.26 ms | 219.7 ms |

- At 16 calls in flight and above, one Node thread is saturated and the latency
  is mostly waiting. These are closed loops: each caller sends its next call
  when the last returns.
- Calls on one key are serialized, so more callers on a key wait longer.
- After another process writes to a key, the next decision on it reads the
  window again, once: 17 ms at 100 events, 25 ms at 1,000, 160 ms at 10,000 and
  1,868 ms at 100,000. **Route a key's traffic to one process.**
- A history-only append takes 0.6 to 0.8 ms at p50. A stored event takes 629
  bytes of table and index.

## Memory

An event of the benchmark's workload takes about 2,340 bytes of heap in the
in-memory store, of which the indexes of the typical set are about 85 bytes. A
key of ten events costs more per event (2,740 bytes). One million events are
2,249 MB of heap and a peak resident size of 2,486 MB. These figures are from
the full run; a stored event is about 350 bytes smaller in the current engine.

10,000 rules take 38 MB of heap.

The limits count events by an upper estimate of their heap, and their defaults
fit a 1 GiB heap ([stores.md](stores.md#what-an-event-is-counted-at)).

## Step budget worst case

`node --expose-gc bench/run.ts --only probe-budget-worst,probe-step-budget`

Every decision has one step budget (`stepBudget`, 500,000 by default); a
decision that runs out is denied with `code: 'step-budget'`. The charges are in
[incremental.md](incremental.md#the-step-budget). Steps are not time, so the
suite builds, for each kind of charge, a decision that spends the whole default
budget on it, on keys as long as the default limits allow. The median of 15
decisions in each of three runs, and the slowest of the 45, at a load average of
8 to 14:

| What the budget is spent on | Median | Slowest |
|---|---:|---:|
| Counts over 24 hours, rescanning (`incremental: false`) | 177 to 253 ms | 369 ms |
| Counts of distinct values over 24 hours, rescanning | 163 to 202 ms | 251 ms |
| 20,000 policies that each end in an error | 162 to 192 ms | 276 ms |
| `like` with a search between two wildcards | 120 to 150 ms | 187 ms |
| Three nested 24-hour windows, from the index | 56 to 174 ms | 217 ms |
| Counts of distinct values over 24 hours, from the index | 91 to 140 ms | 200 ms |
| Scopes `principal in`, a principal with 15,000 parents | 99 to 130 ms | 231 ms |
| Cedar expression nodes | 100 to 121 ms | 136 ms |
| 600,000 policies with no condition | 95 to 105 ms | 132 ms |
| Equality of sets of 10,000 strings | 79 to 91 ms | 116 ms |

On a quieter machine, at a load average of 2.0 to 2.7, the slowest decision of
the default evaluator was 168 ms and of the rescanning one 192 ms.

The time to the deny grows with `stepBudget` and, for the rows that read events,
with the length of the key: raising `stepBudget`, `maxWindowBytes` or
`historyLimit` raises it. A decision that waits for providers is evaluated again
as results arrive, and each evaluation has a budget of its own.

## Against the reference implementation

`node --expose-gc bench/run.ts --only reference`

Typical rule set, one key. The two are not measured alike: the CLI figure is the
time a whole `dogwood replay` takes for each added decision, and the wasm build
is version 1.2.0 (the CLI is 1.3.0), called in process.

| Events on the key | dogwood-ts p50, in process | Reference CLI, per added decision | Reference wasm build, p50 |
|---:|---:|---:|---:|
| 100 | 0.142 ms | 0.328 ms | 0.792 ms |
| 1,000 | 0.140 ms | 1.752 ms | 9.973 ms |
| 10,000 | 0.084 ms | 37.77 ms | 372.6 ms |
| 100,000 | 0.091 ms | 1,017 ms | 34,860 ms |

Every verdict and every list of determining rules matched: 520 decisions through
the CLI and 504 through the wasm build.

## Known slow cases

- **A count of distinct values, or a sum over them, costs what its window
  holds.** `engine.plan()` reports such a condition as `enumerating`. On a key
  of 300,000 events with one event a second, one such count takes 0.031 ms at
  p50 with a window of a minute, 0.649 ms with an hour, and 26.67 ms (p99 50.69
  ms) with a day. Under the default budget it is denied once its window holds
  about 100,000 matching events. Plain counts and sums are read off the index
  and take 0.05 ms or less at every size (`--only probe-aggregate-rules`).
- **Without an index, a decision costs what the key holds** and is denied for
  the step budget on keys of tens of thousands of events
  ([incremental.md](incremental.md#how-large-a-window-the-default-budget-allows)).
- **A Postgres key written from several processes gets nothing from the window
  cache**: 233 events a second with it and 215 without.
- **Many rules in scope of one request** cost in proportion: 6.5 ms at p50 for
  1,000 temporal rules on one action.
- **A budget deny takes longer on a longer key**, because the events a loop
  reads are spread over the heap. For nested windows read from the index it
  takes 1.4 to 1.8 times as long at 30,000 events as at 3,000.

## Method and machine

| | |
|---|---|
| Machine | AMD Ryzen 5 3600X, 6 cores and 12 threads, 31.2 GB RAM, Linux 6.17.9 x64 |
| Runtime | Node v22.19.0, TypeScript run by type stripping |
| Load | Shared with other work: load average 5 to 14 during the full run |
| Full run | `bench/results/2027-01-02-10a3425-full.md` and `.json`: the engine at commit `352b268`, 135 scenarios, every generated table |
| Single probes | `bench/results/2027-01-02-8c9e911-open-findings.md`, the engine at commit `888b1e7` |

The history, rule count, key, thread, stream, Postgres, memory and reference
figures are from the full run. The figures for policy load, the step budget,
distinct counts and one-minute windows without an index are from later runs of
the single probes, whose output is not committed: the engine has changed since
the full run in ways that alter those. The committed tables for them are out of
date.

- **One process per scenario**, one at a time, each with a time budget. A
  scenario that overruns is reported as partial or not finished.
- **Deterministic input.** Policies, schemas, history and requests come from
  seeded generators (`bench/lib/workload.ts`): ten rule templates modeled on the
  reference's examples (separation of duty, open sessions, rate and spend caps,
  distinct counts, plain Cedar rules), with thresholds set so that requests are
  decided both ways.
- **Two evaluators on the same input.** Scenario `X` runs the engine as it
  comes, and `X@rescan` with `incremental: false` (Postgres: `cache: false`) and
  the step budget lifted. Their verdicts are compared on every request both
  decide, and agreed in all 64 pairs of the full run. At 100,000 and 1,000,000
  events the rescanning runs have 30 and 5 decisions, so they have no meaningful
  p99.
- **Latency** is one `process` call on a request, timed after warm-up. Every
  request is recorded, so the key grows by one event a decision. Memory is
  `heapUsed` after a forced garbage collection.

`node bench/rescan-ab.ts <src dir> [<src dir> ...]` times the rescanning
evaluator of several source trees on one input.
`bench/results/import-commit-49e7131/` is the first run of the suite, on an
early prototype, kept for comparison.

## The CI check

The `bench` job runs `npm run bench:ci`: the quick matrix, then a check of its
scaling shape (`bench/lib/shape.ts`). It compares ratios between two figures of
the same run, so a slow or busy runner moves both sides together. No threshold
is in milliseconds. The Postgres scenarios are skipped there.

| Check | Ratio of | Recorded median (range over 12 runs) | Limit |
|---|---|---|---|
| `mixed-100k-over-100` | typical rules: decision p50 on a key of 100,000 events over one of 100 | 1.16x (1.03 to 1.31) | 3.49x |
| `mixed-10k-over-100` | typical rules: 10,000 events over 100 | 1.11x (0.965 to 1.37) | 3.32x |
| `short-10k-over-100` | one-minute windows: 10,000 events over 100 | 1.09x (0.974 to 1.34) | 3.28x |
| `long-10k-over-100` | windows over the whole history: 10,000 events over 100 | 1.06x (0.875 to 1.37) | 3.18x |
| `aggregate-10k-over-100` | counts, sums and distinct counts: 10,000 events over 100 | 11.7x (8.15 to 13.4) | 35.1x |
| `rules-1k-over-100` | decision p50 under 1,000 rules over 100 rules, ten in scope either way | 0.994x (0.905 to 1.07) | 2.98x |
| `keys-100-over-1` | a key of 100 events among 100 keys over the same key alone | 1.35x (1.1 to 1.77) | 4.05x |
| `load-1k-over-100` | load time of 1,000 rules over 100 rules | 10.3x (8.73 to 13) | 31x |

**What fails it**: a ratio above its limit, a verdict on which the two
evaluators disagree, or a scenario that is missing or did not finish. A row that
fails by less than twice its limit has its scenarios run again, up to twice, and
the log says `attempt 2 of 3`; a larger failure counts at once.

**What it cannot see**: a uniform slowdown, where every decision takes twice as
long at every size. Run `node bench/compare.ts` on two runs from one machine for
that.

**Reading the log.** The last table printed is the check: one row per ratio,
with this run's value, the recorded one and the limit. On a healthy run the size
ratios are near 1, the aggregation-heavy one is near 12 or below, and the load
ratio is near 10.

**Why a tolerance of 3.** Each limit is the recorded median times 3. Over the 12
recorded runs, made at a load average of 9 to 19, the worst ratio was 1.31 times
its median, so 3 leaves more than a factor of two above the noise. The
regressions the check exists for move a ratio by far more. Setting
`BENCH_INJECT_RESCAN=1` (no index) gave 80.3x on `mixed-10k-over-100`, and
`BENCH_INJECT_QUADRATIC=1` (a cost quadratic in the events seen) gave 109x; both
fail the check, as they should.

**Recording the baseline again**, after a change that is meant to alter a ratio,
or if GitHub's runners sit persistently above twice a recorded value:

    for i in $(seq 12); do node --expose-gc bench/run.ts --quick --only history-,rules-wide,keys- --out /tmp/shape-$i.json; done
    node bench/compare.ts --record-shape bench/shape-baseline.json /tmp/shape-*.json

## What is not measured

- An idle machine: every figure was taken with other work running.
- A Postgres with durable commits, a remote one, any version but 16.13, and
  latency at an offered load below saturation.
- Information providers, `processAsync` with the in-memory store, and several
  engines sharing one in-memory store.
- The full matrix on Node 24 and 26.
