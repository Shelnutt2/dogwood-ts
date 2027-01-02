# Performance

What the engine costs, measured: decision latency, throughput, memory and
policy load time against the size of a key's history, the size of the policy
set, the number of keys, worker threads, live streams, the Postgres store, and
a set of worst cases. Every scenario is run twice on the same input, by the
engine as it evaluates by default and by the evaluator it had before
incremental evaluation, so "before" and "after" are in one table.

Every figure on this page comes from the committed result file named in
[The run](#the-run), which `npm run bench` produces, or from the command
written beside it. The targets at the end are proposals for Seth to accept or
change; the column beside each says what was measured.

    npm run bench:quick     # about 90 to 100 seconds: a cut-down pass over the same code paths
    npm run bench           # the full matrix, about 45 minutes on the machine below
    npm run bench:ci        # the quick pass, then the scaling-shape check CI runs
    node bench/compare.ts <before.json> <after.json>                  # two runs side by side
    node bench/compare.ts --shape bench/shape-baseline.json <run.json>   # the scaling-shape check on a run

## Summary

- **With the default evaluator a decision no longer costs more on a larger
  key.** Typical ten-rule set, one key: p50 0.06 to 0.08 ms and p99 0.19 to
  0.24 ms at every size from 100 to 1,000,000 events. The rescanning evaluator
  on the same input goes from 0.26 ms at 100 events to 24 ms at 10,000, 139 ms
  at 100,000 and 582 ms at 1,000,000 (p50).
- **The two evaluators gave the same verdicts** in all 64 scenario pairs that
  ran both, on every request both decided, and every scenario decides both
  ways (the allow / forbid / no permit / error counts are in each table). No
  decision in a measured scenario was denied with an error.
- **The aggregation-heavy set is the exception**: p50 0.10 ms at 100 events,
  1.1 ms at 10,000 and 1.6 ms at 1,000,000, where p99 is 7.7 ms. The cost is
  in one shape of rule, a count of distinct values, which visits what its
  window holds; the plan reports all nine conditions of the set as indexed
  ([Open](#open), 1; since this run the plan reports such a condition as
  `enumerating`).
- **Rule count**: with ten rules in scope of a request, p50 is 0.11 to 0.14 ms
  from 10 to 10,000 rules; with 200 in scope, 0.92 ms (p99 2.7 ms); with 1,000
  in scope, 6.5 ms (p99 9.3 ms).
- **Policy load time follows the number of actions, not only the number of
  rules**, in the run on this page: 10,000 rules load in 1.9 s over 50
  actions and in 12.5 s over 1,000 actions. Since then the type checker
  checks a policy once for the actions it cannot tell apart, and the same
  rules load in about 1.1 s whatever the number of actions
  ([Open](#open), 3).
- **Other keys cost nothing**: p50 0.08 to 0.10 ms on a small key among 100
  to 20,000 keys, and 0.22 ms among 10,000 keys holding 1,000,000 events
  between them.
- **Memory**: 2,340 bytes of heap per retained event (2.25 GB for 1,000,000
  events), of which the indexes of the typical set are about 85 bytes.
- **A live stream** of 1,000,000 events under `max_horizon` runs at 34,000
  events a second on one thread with a decision p99 of 0.14 ms; the rescanning
  evaluator manages 360 to 3,100 events a second and does not finish in its
  120 s.
- **A decision that runs out of steps is denied after 99 to 262 ms** (the
  slowest decision of each case) by the default evaluator: the proposed 50 ms
  is not met, and the time grows with the key ([Open](#open), 4). Since the
  second security pass and the stored-event change: 42 to 54 ms on these
  cases, and 0.14 s at the median (0.17 at the slowest) for the worst
  decision the default options allow (section 6).
- **Postgres, on a local test cluster whose commits wait for no disk**: one
  caller's decision takes 0.77 to 1.02 ms (p50) and at most 2.2 ms (p99) on a
  key of 100 to 100,000 events with the window cache; without it 6.4 ms at
  100 events and 1.7 s at 100,000. Sixteen calls in flight over many keys
  reach 3,100 events a second from one process and 3,400 from four, with a
  decision p99 of 30 ms. One key written to from four processes gets nothing
  from the cache: 233 events a second.
- **The reference's verdicts matched** on all 520 decisions replayed through
  its CLI and all 504 made by its wasm build, determining rules included.
- **Still open.** Three have a section each under [Open](#open): a count of
  distinct values costs what its window holds; the rescanning evaluator reads
  every event of the key on each decision; a budget deny takes longer on a
  longer key. (The fourth section there, policy load time in proportion to
  rules times actions, is fixed since.) Three
  more have their tables in section 6: `like` with a pathological pattern
  (3.0 s for one decision, inside the budget); deeply nested policy text
  overflows the stack; a key stops recording at 86,591 of these events under
  the default limits.

## How it is measured

- **One process per scenario**, one at a time, each with a wall-clock budget.
  A scenario that overruns is stopped and reported as "did not finish" or
  "partial" with how far it got; nothing is skipped silently. Status is in
  every generated table.
- **Deterministic input.** Policies, schemas, history and requests come from
  seeded generators (`bench/lib/workload.ts`, workload version 2): ten rule
  templates modelled on the reference's documentation examples (separation of
  duty, open session with `since`, rate and spend caps with `count` and `sum`,
  distinct counts, plain Cedar rules), skewed principals, and thresholds set
  so that requests are decided both ways.
- **Two evaluators, same input.** The scenario `X` runs the engine with its
  defaults: temporal conditions are planned over per-key indexes and only the
  policies whose scope can match are considered ("indexed";
  [docs/incremental.md](incremental.md)). The scenario `X@rescan` runs it with
  `incremental: false` (through Postgres, `cache: false`): the evaluator from
  before incremental evaluation, which walks the key's window and considers
  every policy. The rescanning runs have their step budget lifted so that they
  finish and can be timed; under the default budget they are denied on large
  keys, which `probe-step-budget` measures. Where one rescanning decision
  takes long it makes fewer decisions, which are the first of the same
  requests.
- **Verdicts are checked, not assumed.** Each scenario reports how many
  requests were allowed, denied by a `forbid`, denied for want of a `permit`,
  and denied with an error, and a digest of its verdicts and determining
  rules. The "Same verdicts" column compares the two evaluators on the
  requests both decided. Rounds of one scenario replay the same input and must
  repeat the same verdicts, or the scenario is marked failed.
- **Limits.** A key holds 100,000 events or 64 MiB by default, and the
  in-memory store 1,000,000 events or 1 GiB (512 MiB since the run these
  figures are from, with sizes counted as the heap an event holds:
  [docs/stores.md](stores.md#what-an-event-is-counted-at)). Every scenario lifts these
  retention limits (`historyLimit`, `maxWindowBytes`, `MemoryStore`'s
  `maxEvents` and `maxBytes`), so that sizes up to 1,000,000 events on a key
  can be timed; `probe-history-limit` measures what the defaults do. No
  scenario records a refused event or trips a history gap: a refused event is
  a note on the scenario and, for Postgres, a failure.
- **Latency** is one `Engine.process` call on a decision request (for
  Postgres, one awaited `PostgresEngine.process`: one transaction), timed with
  `performance.now()` inside the scenario's process after warm-up. Each
  measured request is recorded, so the key grows by one event per decision.
  The first decision an engine makes on a key, where its index is built, is
  reported separately as "First decision". Memory is `heapUsed` after a forced
  garbage collection.
- **Noise.** The machine was shared with other work (see the load averages
  below), and the in-memory figures are fractions of a millisecond. Rounds
  rebuild the engine and the generated Markdown has each scenario's per-round
  spread. Read a single latency as good to about a factor of two.

## The run

| | |
| --- | --- |
| Result file | `bench/results/2027-01-02-10a3425-full.json`, with every generated table in the `.md` beside it |
| Measured on | main at `352b268`, which has incremental evaluation, plus this suite (`10a3425` in the file's name), clean tree |
| Machine | AMD Ryzen 5 3600X, 6 cores / 12 threads, 31.2 GB RAM, Linux 6.17.9 x64 |
| Runtime | Node v22.19.0 (V8 12.4), TypeScript run by type stripping |
| Load average (1 / 5 / 15 min) | 5.3 / 5.6 / 7.0 at the start, 13.6 / 10.9 / 9.4 at the end |
| Wall time | 2,373 s |
| Scenarios | 135: 131 ok, 4 partial (the three rescanning streams, which are given 120 s, and the wasm comparison at 100,000 events), none failed or skipped |
| Postgres | PostgreSQL 16.13 from `scripts/pg-test-cluster.sh`, over a unix socket, with that script's test settings (see [Postgres store](#8-postgres-store)) |
| Reference | `dogwood` 1.3.0 built from `51a1647`, and `@aws/dogwood-wasm` 1.2.0 |

Which commit each committed file was measured on. The commit in a result
file's name is the commit of this suite's branch at the time, which rebasing
and merging have since replaced; what identifies the engine measured is the
main it was based on:

| File | Measured on |
| --- | --- |
| `bench/results/2027-01-02-10a3425-full.json` and `.md` | main at `352b268` plus this suite: the run on this page |
| `bench/results/2027-01-02-8c9e911-open-findings.json` and `.md` | main at `888b1e7` plus this suite: the three probes of [Open](#open), written after the full run |
| `bench/shape-baseline.json` | twelve quick runs on main at `352b268` plus this suite (`5ea5ee7` in its `recorded` field): what [the CI check](#the-ci-check) compares with |
| `bench/results/import-commit-49e7131/` | the prototype as imported, with version 1 of the workload: the first full run, kept for the record and quoted below only where it says what main has changed |

Nothing under `src/` differs between `352b268` and `888b1e7`
(`git diff 352b268 888b1e7 -- src` prints nothing), so the full run was not
made again. The scenarios it ran are unchanged in the suite since; the
three probes take about six minutes more (357 s in the run that wrote their
file).

## 1. History size, one key

`node --expose-gc bench/run.ts --only history-`

One partition key holding 100 to 1,000,000 events, and five rule sets of ten
rules: the typical set with windows of 1 minute to 24 hours; the same with
every window 1 minute; the same with every window covering the whole history;
an aggregation-heavy set (counts, sums, distinct counts); and a set with no
temporal rule.

| Scenario | Size | Indexed p50 ms | Indexed p99 ms | Rescan p50 ms | Rescan p99 ms | Rescan / indexed p50 | Same verdicts | Indexed: allow / forbid / no permit / error |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| history-mixed-100 | 100 x 1 | 0.059 | 0.186 | 0.261 | 1.390 | 4.4x | yes (first 1000) | 630 / 275 / 95 / 0 |
| history-mixed-1k | 1,000 x 1 | 0.064 | 0.199 | 2.411 | 5.204 | 37.7x | yes (first 1000) | 650 / 254 / 96 / 0 |
| history-mixed-10k | 10,000 x 1 | 0.070 | 0.227 | 24.30 | 39.36 | 347.1x | yes (first 300) | 372 / 540 / 88 / 0 |
| history-mixed-100k | 100,000 x 1 | 0.056 | 0.185 | 139.3 | 191.0 | 2,488x | yes (first 30) | 1301 / 515 / 184 / 0 |
| history-mixed-1M | 1,000,000 x 1 | 0.078 | 0.242 | 582.0 | 714.3 | 7,461x | yes (first 5) | 348 / 1560 / 92 / 0 |
| history-short-100 | 100 x 1 | 0.108 | 0.422 | 0.225 | 1.728 | 2.1x | yes (first 1000) | 167 / 778 / 55 / 0 |
| history-short-1k | 1,000 x 1 | 0.065 | 0.204 | 0.241 | 1.454 | 3.7x | yes (first 1000) | 242 / 758 / 0 / 0 |
| history-short-10k | 10,000 x 1 | 0.066 | 0.181 | 0.410 | 1.131 | 6.2x | yes (first 300) | 183 / 778 / 39 / 0 |
| history-short-100k | 100,000 x 1 | 0.056 | 0.195 | 8.422 | 15.25 | 150.4x | yes (first 30) | 387 / 1509 / 104 / 0 |
| history-short-1M | 1,000,000 x 1 | 0.076 | 0.219 | 105.3 | 106.7 | 1,385x | yes (first 5) | 348 / 1560 / 92 / 0 |
| history-long-100 | 100 x 1 | 0.056 | 0.178 | 0.275 | 1.367 | 4.9x | yes (first 1000) | 630 / 275 / 95 / 0 |
| history-long-1k | 1,000 x 1 | 0.054 | 0.180 | 4.870 | 26.70 | 90.2x | yes (first 1000) | 650 / 254 / 96 / 0 |
| history-long-10k | 10,000 x 1 | 0.059 | 0.174 | 32.79 | 48.12 | 555.8x | yes (first 300) | 581 / 282 / 137 / 0 |
| history-long-100k | 100,000 x 1 | 0.051 | 0.184 | 568.5 | 1,208 | 11,147x | yes (first 30) | 1679 / 60 / 261 / 0 |
| history-long-1M | 1,000,000 x 1 | 0.069 | 0.183 | 5,518 | 6,690 | 79,964x | yes (first 5) | 777 / 1038 / 185 / 0 |
| history-aggregate-100 | 100 x 1 | 0.103 | 0.341 | 0.602 | 1.718 | 5.8x | yes (first 1000) | 734 / 266 / 0 / 0 |
| history-aggregate-1k | 1,000 x 1 | 0.306 | 1.542 | 4.428 | 7.471 | 14.5x | yes (first 1000) | 739 / 261 / 0 / 0 |
| history-aggregate-10k | 10,000 x 1 | 1.077 | 3.314 | 54.68 | 106.9 | 50.8x | yes (first 300) | 730 / 270 / 0 / 0 |
| history-aggregate-100k | 100,000 x 1 | 1.212 | 3.379 | 388.8 | 681.2 | 320.8x | yes (first 30) | 1066 / 468 / 466 / 0 |
| history-aggregate-1M | 1,000,000 x 1 | 1.622 | 7.668 | 431.6 | 535.7 | 266.1x | yes (first 5) | 1024 / 540 / 436 / 0 |
| history-cedar-100 | 100 x 1 | 0.036 | 0.210 | 0.033 | 0.138 | 0.9x | yes (first 1000) | 286 / 27 / 687 / 0 |
| history-cedar-1k | 1,000 x 1 | 0.038 | 0.126 | 0.034 | 0.115 | 0.9x | yes (first 1000) | 283 / 38 / 679 / 0 |
| history-cedar-10k | 10,000 x 1 | 0.042 | 0.134 | 0.061 | 0.156 | 1.5x | yes (first 300) | 289 / 40 / 671 / 0 |
| history-cedar-100k | 100,000 x 1 | 0.036 | 0.138 | 0.104 | 0.165 | 2.9x | yes (first 30) | 578 / 64 / 1358 / 0 |
| history-cedar-1M | 1,000,000 x 1 | 0.074 | 0.176 | 0.131 | 0.143 | 1.8x | yes (first 5) | 586 / 57 / 1357 / 0 |

- Every temporal condition of these sets is planned as indexed (5 of 5; 9 of
  9 for the aggregation-heavy set): the "Plan" column of the generated table.
- The indexed figures are flat within noise for every set but the
  aggregation-heavy one, which grows about sixteenfold from 100 to 1,000,000
  events ([Open](#open), 1).
- A one-minute window does not bound the rescanning evaluator: 8.4 ms at
  100,000 events and 105 ms at 1,000,000 with every window at one minute
  ([Open](#open), 2).
- The rescanning rows at 100,000 and 1,000,000 events have 30 and 5 samples;
  their p99 is close to, or is, the maximum.
- With no temporal rule the two evaluators differ only in the policy index,
  and ten rules are too few for it to show: those rows are noise around 0.04
  to 0.13 ms.
- The slowest single indexed decision at 1,000,000 events took 28.8 ms (one
  in 2,000; the heap is 2.25 GB and a garbage collection lands on a request
  now and then).

Memory and the cost of loading, typical set, default evaluator:

| Scenario | Append events/s | First decision ms | Heap B/event | Heap B/event after decisions | Peak RSS MB |
| --- | --- | --- | --- | --- | --- |
| history-mixed-100 | 29,382 | 0.484 | 2,450 | 2,627 | 115 |
| history-mixed-1k | 31,585 | 0.450 | 2,476 | 2,526 | 123 |
| history-mixed-10k | 50,579 | 0.728 | 2,371 | 2,413 | 154 |
| history-mixed-100k | 60,967 | 0.734 | 2,337 | 2,345 | 366 |
| history-mixed-1M | 64,867 | 0.867 | 2,344 | 2,345 | 2,486 |

"Heap B/event" is read after the history is loaded and before any decision;
"after decisions" is read again once the indexes exist, over the events then
held. The two are the same because the store
keeps the indexes up to date as events are appended: nothing is built on the
first decision, which takes under a millisecond at every size. What the
indexes weigh shows against the rescanning runs, which keep none: 2,258 bytes
per event at 1,000,000 events against 2,344 here. One million events are
2,249 MB of heap and a peak resident size of 2,486 MB.

**An independent run.** The orchestrator ran two of these rows again, not on
this page's run but on the merged tree (this suite on main at `6298498`), on
the same machine at a load average of about 8, with
`node --expose-gc bench/run.ts --only history-mixed-1M,history-mixed-100k`:

| Scenario | Run | Indexed p50 ms | Indexed p99 ms | Indexed max ms | Rescan p50 ms | Heap B/event |
| --- | --- | --- | --- | --- | --- | --- |
| history-mixed-100k | this page | 0.056 | 0.185 | 2.509 | 139.3 | 2,337 |
| history-mixed-100k | the orchestrator's | 0.055 | 0.153 | | 152.8 | |
| history-mixed-1M | this page | 0.078 | 0.242 | 28.76 | 582.0 (5 decisions) | 2,344 |
| history-mixed-1M | the orchestrator's | 0.105 | 0.480 | 39.2 | 245.4 (5 decisions) | 2,344 |

The empty cells were not reported. The indexed figures of the two runs agree
within the factor of two that a single latency here is good to; both made
2,000 indexed decisions at 1,000,000 events. The rescanning figure at
1,000,000 events rests on five decisions in each run and differs by more
than that factor.

## 2. Policy set size

`node --expose-gc bench/run.ts --only rules-,probe-rule-limit`

1,000 events on one key. "Wide" sets put ten rules on each action, so a
request is in scope of ten whatever the size of the set; the `50actions` set
puts 200 on each; "dense" sets put every rule on one action.

| Scenario | Size | Indexed p50 ms | Indexed p99 ms | Rescan p50 ms | Rescan p99 ms | Rescan / indexed p50 | Same verdicts | Plan |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| rules-wide-10 | 1,000 x 1 | 0.123 | 0.248 | 2.462 | 4.675 | 20.0x | yes (first 100) | 5 temporal conditions: 5 indexed, 0 partial, 0 rescanned |
| rules-wide-100 | 1,000 x 1 | 0.129 | 0.236 | 1.101 | 3.516 | 8.5x | yes (first 100) | 50 temporal conditions: 50 indexed, 0 partial, 0 rescanned |
| rules-wide-1k | 1,000 x 1 | 0.108 | 0.202 | 1.249 | 4.131 | 11.6x | yes (first 100) | 500 temporal conditions: 500 indexed, 0 partial, 0 rescanned |
| rules-wide-5k | 1,000 x 1 | 0.140 | 0.269 | 3.203 | 6.299 | 22.9x | yes (first 100) | 2500 temporal conditions: 2500 indexed, 0 partial, 0 rescanned |
| rules-wide-10k | 1,000 x 1 | 0.141 | 0.428 | 5.942 | 8.578 | 42.1x | yes (first 100) | 5000 temporal conditions: 5000 indexed, 0 partial, 0 rescanned |
| rules-wide-10k-unpinned | 1,000 x 1 | 0.142 | 0.540 | 5.954 | 11.12 | 41.9x | yes (first 100) | 5000 temporal conditions: 5000 indexed, 0 partial, 0 rescanned |
| rules-wide-10k-50actions | 1,000 x 1 | 0.919 | 2.701 | 33.38 | 55.54 | 36.3x | yes (first 50) | 5000 temporal conditions: 5000 indexed, 0 partial, 0 rescanned |
| rules-dense-100 | 1,000 x 1 | 0.603 | 3.550 | 37.79 | 70.17 | 62.7x | yes (first 100) | 50 temporal conditions: 50 indexed, 0 partial, 0 rescanned |
| rules-dense-1k | 1,000 x 1 | 6.464 | 9.277 | 203.4 | 358.3 | 31.5x | yes (first 50) | 500 temporal conditions: 500 indexed, 0 partial, 0 rescanned |

Load time (`new Engine`, which parses, expands, validates, type-checks and
plans), default evaluator:

| Scenario | Rules | Load ms (p50) | Policy set heap MB |
| --- | --- | --- | --- |
| rules-wide-10 | 10 | 6.21 | 0.31 |
| rules-wide-100 | 100 | 29.07 | 0.54 |
| rules-wide-1k | 1000 | 257.8 | 4.07 |
| rules-wide-5k | 5000 | 3,067 | 19.23 |
| rules-wide-10k | 10000 | 12,528 | 38.11 |
| rules-wide-10k-unpinned | 10000 | 12,740 | 34.92 |
| rules-wide-10k-50actions | 10000 | 1,918 | 32.48 |
| rules-dense-100 | 100 | 37.41 | 0.50 |
| rules-dense-1k | 1000 | 229.1 | 3.62 |

Load time does not follow the rule count alone. Twice the rules over twice
the actions took four times as long (3.1 s for 5,000 rules over 500 actions,
12.5 s for 10,000 over 1,000), while the same 10,000 rules over 50 actions
loaded in 1.9 s (2.0 s the second time). The import commit loaded its
10,000-rule set over 1,000 actions in 2.8 s
(`bench/results/import-commit-49e7131/`), before the type checker and the
validator audit. [Open](#open), 3 has the same rules over 10 to 1,000
actions, before and after the change that took the actions out of it.

**How many temporal rules a pinned event schema admits.** The reference
rewrites every temporal condition to a key-local form when the event schema
has a universal pin, and charges the nodes of that rewrite to one budget of
1,000,000 for the whole policy text; this validator counts the same charges.
The rule sets above are small enough to stay under it at 10,000 rules. The
set below (five rule shapes over 50 actions, about 200 nodes a rule) does
not: both validators refuse 10,000 of them under the default event schema and
accept them under the same schema without its pin.

**Five rule shapes over 50 actions (200 rules an action at 10,000); 2,000 events on the key**

| rules | event schema | this validator | load ms (min of 3) | reference `dogwood validate` | plan | indexed p50 ms | indexed p99 ms | rescan p50 ms | rescan p99 ms | indexed: allow / deny / error |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | default (pins the caller) | accepted | 8.800 | accepted (15 ms, whole process) | 8 of 8 conditions indexed | 0.023 | 0.075 | 0.015 | 0.399 | 91 / 1909 / 0 |
| 100 | default (pins the caller) | accepted | 20.80 | accepted (38 ms, whole process) | 80 of 80 conditions indexed | 0.017 | 0.039 | 0.377 | 1.124 | 410 / 1590 / 0 |
| 1,000 | default (pins the caller) | accepted | 138.6 | accepted (310 ms, whole process) | 800 of 800 conditions indexed | 0.038 | 0.125 | 3.874 | 11.24 | 382 / 1618 / 0 |
| 5,000 | default (pins the caller) | accepted | 686.3 | accepted (1548 ms, whole process) | 4000 of 4000 conditions indexed | 0.187 | 0.712 | 16.93 | 46.11 | 407 / 1593 / 0 |
| 10,000 | default (pins the caller) | refused: lowering exceeds the node budget of 1000000 | 412.9 | refused: lowering exceeds the node budget of 1000000 |
| 10,000 | default without its pin | accepted | 1,377 | accepted (2352 ms, whole process) | 8000 of 8000 conditions indexed | 0.383 | 1.327 | 29.71 | 61.61 | 397 / 1603 / 0 |

## 3. Many keys in one engine

`node --expose-gc bench/run.ts --only keys-`

Typical set; the keys' events are interleaved in one engine, and each request
goes to a key chosen at random.

| Scenario | Size | Indexed p50 ms | Indexed p99 ms | Rescan p50 ms | Rescan p99 ms | Rescan / indexed p50 | Same verdicts | Indexed: allow / forbid / no permit / error |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| keys-100x100 | 100 x 100 | 0.082 | 0.164 | 0.298 | 0.878 | 3.6x | yes (first 500) | 354 / 84 / 62 / 0 |
| keys-100x1k | 1,000 x 100 | 0.080 | 0.183 | 2.846 | 4.827 | 35.6x | yes (first 200) | 324 / 96 / 80 / 0 |
| keys-1kx100 | 100 x 1,000 | 0.084 | 0.237 | 0.463 | 1.333 | 5.5x | yes (first 500) | 341 / 76 / 83 / 0 |
| keys-10kx10 | 10 x 10,000 | 0.099 | 0.261 | 0.095 | 0.336 | 1.0x | yes (first 500) | 389 / 19 / 92 / 0 |
| keys-20kx10 | 10 x 20,000 | 0.089 | 0.257 | 0.104 | 0.347 | 1.2x | yes (first 500) | 387 / 18 / 95 / 0 |
| keys-10kx100 | 100 x 10,000 | 0.218 | 0.302 | 1.277 | 7.188 | 5.9x | yes (first 100) | 335 / 90 / 75 / 0 |
| keys-100x1k-unpinned | 1,000 x 100 | 0.099 | 0.178 | 233.4 | 635.8 | 2,358x | yes (first 50) | 127 / 47 / 26 / 0 |

| Scenario | First decision ms | Heap B/event | Heap B/event after decisions | Peak RSS MB |
| --- | --- | --- | --- | --- |
| keys-100x100 | 0.536 | 2,406 | 2,424 | 163 |
| keys-100x1k | 0.620 | 2,343 | 2,346 | 366 |
| keys-1kx100 | 0.728 | 2,383 | 2,385 | 369 |
| keys-10kx10 | 0.844 | 2,739 | 2,738 | 410 |
| keys-20kx10 | 0.622 | 2,742 | 2,741 | 687 |
| keys-10kx100 | 0.826 | 2,382 | 2,382 | 2,499 |
| keys-100x1k-unpinned | 0.595 | 2,312 | 2,314 | 361 |

A decision reads its own key. Among 10,000 keys of 100 events (1,000,000
events in one engine) p50 is 0.22 ms where the import commit took 417 ms; it
is higher than the 0.08 ms of the smaller runs, in a 2.3 GB heap where nearly
every request lands on a key not touched since it was loaded (not
investigated further). Without a partition pin the 100,000 events are one
history: 0.10 ms indexed, 233 ms rescanning. Keys of ten events cost more
heap per event (2,740 bytes) than larger ones (2,340 to 2,410).

## 4. One engine per worker thread

`node --expose-gc bench/run.ts --only workers-`

Each thread has its own engine holding 10 keys of 1,000 events; nothing is
shared. "Per second" is the sum over threads.

| Scenario | Size | Indexed p50 ms | Indexed p99 ms | Indexed per second | Rescan p50 ms | Rescan p99 ms | Rescan per second | Indexed: allow / forbid / no permit / error |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| workers-1 | 1,000 x 10 x 1 workers | 0.060 | 0.205 | 12,169 decisions | 3.191 | 6.097 | 291 decisions | 1943 / 658 / 399 / 0 |
| workers-2 | 1,000 x 10 x 2 workers | 0.073 | 0.198 | 19,219 decisions | 3.985 | 8.056 | 474 decisions | 4225 / 907 / 868 / 0 |
| workers-4 | 1,000 x 10 x 4 workers | 0.107 | 0.320 | 25,561 decisions | 4.321 | 8.536 | 835 decisions | 8173 / 2016 / 1811 / 0 |
| workers-8 | 1,000 x 10 x 8 workers | 0.120 | 2.237 | 33,798 decisions | 7.573 | 19.43 | 911 decisions | 15901 / 4560 / 3539 / 0 |
| workers-12 | 1,000 x 10 x 12 workers | 0.132 | 3.563 | 33,645 decisions | 13.18 | 33.09 | 810 decisions | 23960 / 6699 / 5341 / 0 |

Throughput goes from 12,200 decisions a second on one thread to 33,800 on
eight and no further on twelve. The machine has six cores and was carrying a
load average of 5 to 13 from other work, and each worker measures for under
a second, so this is a floor on how engines in threads scale, not a ceiling.

## 5. Live stream under `max_horizon`

`node --expose-gc bench/run.ts --only stream-`

A stream of 1,000,000 events, one in four a decision request, with
`max_horizon` set so that old events are evicted as new ones arrive. "Per
second" is events through `process`, requests and history together. The
rescanning runs are given 120 seconds and report how far they got.

| Scenario | Size | Indexed p50 ms | Indexed p99 ms | Indexed per second | Rescan p50 ms | Rescan p99 ms | Rescan per second | Same verdicts | Indexed: allow / forbid / no permit / error |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| stream-10m-1key-1M | 1,000,000 of 1,000,000 over 1 | 0.044 | 0.140 | 34,375 events | 1.071 | 3.634 | 3,093 events | yes (first 2000) | 136999 / 87576 / 25806 / 0 |
| stream-1h-1key-1M | 1,000,000 of 1,000,000 over 1 | 0.043 | 0.137 | 33,874 events | 9.590 | 34.85 | 360 events | yes (first 2000) | 130298 / 96283 / 23800 / 0 |
| stream-1h-100keys-1M | 1,000,000 of 1,000,000 over 100 | 0.061 | 0.177 | 24,870 events | 2.486 | 12.55 | 1,335 events | yes (first 2000) | 132609 / 81180 / 36127 / 0 |

| Scenario | Status | Events per key x keys | Decisions | p50 ms | p99 ms | max ms | Peak RSS MB |
| --- | --- | --- | --- | --- | --- | --- | --- |
| stream-10m-1key-1M | ok | 1,000,000 of 1,000,000 over 1 | 250,381 | 0.044 | 0.140 | 8.404 | 172 |
| stream-10m-1key-1M@rescan | PARTIAL | 331,264 of 1,000,000 over 1 | 83,221 | 1.071 | 3.634 | 16.63 | 168 |
| stream-1h-1key-1M | ok | 1,000,000 of 1,000,000 over 1 | 250,381 | 0.043 | 0.137 | 11.48 | 249 |
| stream-1h-1key-1M@rescan | PARTIAL | 39,168 of 1,000,000 over 1 | 9,866 | 9.590 | 34.85 | 100.8 | 173 |
| stream-1h-100keys-1M | ok | 1,000,000 of 1,000,000 over 100 | 249,916 | 0.061 | 0.177 | 12.86 | 2,514 |
| stream-1h-100keys-1M@rescan | PARTIAL | 143,400 of 1,000,000 over 100 | 35,439 | 2.486 | 12.55 | 383.0 | 473 |

Memory stays flat on one key (a peak resident size of 172 and 249 MB with
600 and 3,600 events retained). The slowest single decision was 8 to 13 ms.
The rescanning evaluator got through 331,264, 39,168 and 143,400 of the
1,000,000 events in its 120 s.

## 6. Worst cases

`node --expose-gc bench/run.ts --only probe-`

### A decision that runs out of steps

Every decision has one step budget (`Options.stepBudget`, default 500,000)
shared by everything it does; running out is a deny with `code:
'step-budget'`. The cases are the ones that ran for seconds or minutes before
the budget bounded all of a decision's work.

**Time until the decision comes back, default step budget (500,000 steps), by both evaluators**

| case | history events | evaluation | plan | decision p50 ms | max ms | outcome |
| --- | --- | --- | --- | --- | --- | --- |
| open session: `!Logout since within 30d Login`, n logins and no logout | 4,000 | indexed | 1 indexed, 0 partial, 0 rescanned | 0.260 | 2.860 | allow |
| open session: `!Logout since within 30d Login`, n logins and no logout | 16,000 | indexed | 1 indexed, 0 partial, 0 rescanned | 0.190 | 0.500 | allow |
| open session: `!Logout since within 30d Login`, n logins and no logout | 64,000 | indexed | 1 indexed, 0 partial, 0 rescanned | 0.170 | 0.310 | allow |
| open session: `!Logout since within 30d Login`, n logins and no logout | 4,000 | rescan | 0 indexed, 0 partial, 1 rescanned | 12.02 | 19.07 | deny: policy 0: temporal evaluation budget exceeded |
| open session: `!Logout since within 30d Login`, n logins and no logout | 16,000 | rescan | 0 indexed, 0 partial, 1 rescanned | 12.48 | 23.33 | deny: policy 0: temporal evaluation budget exceeded |
| open session: `!Logout since within 30d Login`, n logins and no logout | 64,000 | rescan | 0 indexed, 0 partial, 1 rescanned | 31.85 | 42.60 | deny: policy 0: temporal evaluation budget exceeded |
| the same with `!(formerly within 1s Logout)` on the left | 2,000 | indexed | 0 indexed, 1 partial, 0 rescanned | 0.100 | 0.420 | allow |
| the same with `!(formerly within 1s Logout)` on the left | 16,000 | indexed | 0 indexed, 1 partial, 0 rescanned | 0.050 | 0.310 | allow |
| the same with `!(formerly within 1s Logout)` on the left | 64,000 | indexed | 0 indexed, 1 partial, 0 rescanned | 0.060 | 0.210 | allow |
| the same with `!(formerly within 1s Logout)` on the left | 2,000 | rescan | 0 indexed, 0 partial, 1 rescanned | 27.83 | 32.28 | deny: policy 0: temporal evaluation budget exceeded |
| the same with `!(formerly within 1s Logout)` on the left | 16,000 | rescan | 0 indexed, 0 partial, 1 rescanned | 45.21 | 58.33 | deny: policy 0: temporal evaluation budget exceeded |
| the same with `!(formerly within 1s Logout)` on the left | 64,000 | rescan | 0 indexed, 0 partial, 1 rescanned | 58.02 | 67.25 | deny: policy 0: temporal evaluation budget exceeded |
| three nested 24h windows over n logins from one device | 3,000 | indexed | 1 indexed, 0 partial, 0 rescanned | 151.9 | 156.8 | deny: policy 1: temporal evaluation budget exceeded |
| three nested 24h windows over n logins from one device | 30,000 | indexed | 1 indexed, 0 partial, 0 rescanned | 147.3 | 150.1 | deny: policy 1: temporal evaluation budget exceeded |
| three nested 24h windows over n logins from one device | 3,000 | rescan | 0 indexed, 0 partial, 1 rescanned | 83.45 | 113.0 | deny: policy 1: temporal evaluation budget exceeded |
| three nested 24h windows over n logins from one device | 30,000 | rescan | 0 indexed, 0 partial, 1 rescanned | 77.63 | 83.27 | deny: policy 1: temporal evaluation budget exceeded |
| three nested 24h windows over n logins from seven devices, nothing to look up by | 3,000 | indexed | 1 indexed, 0 partial, 0 rescanned | 89.49 | 98.54 | deny: policy 1: temporal evaluation budget exceeded |
| three nested 24h windows over n logins from seven devices, nothing to look up by | 30,000 | indexed | 1 indexed, 0 partial, 0 rescanned | 242.3 | 261.6 | deny: policy 1: temporal evaluation budget exceeded |
| three nested 24h windows over n logins from seven devices, nothing to look up by | 3,000 | rescan | 0 indexed, 0 partial, 1 rescanned | 79.48 | 101.0 | deny: policy 1: temporal evaluation budget exceeded |
| three nested 24h windows over n logins from seven devices, nothing to look up by | 30,000 | rescan | 0 indexed, 0 partial, 1 rescanned | 82.83 | 95.07 | deny: policy 1: temporal evaluation budget exceeded |

- indexed: the decisions that ran out of steps came back after at most 98.54 to 261.61 ms (the slowest single decision of each case and size)
- rescan: the decisions that ran out of steps came back after at most 19.07 to 113.02 ms (the slowest single decision of each case and size)
- indexed: the open-session rule is still decided, not denied for budget, with 64000 logins and no logout
- rescan: the open-session rule starts denying every request for budget once the principal has 706 logins and no logout inside the window

**Since this run: the second security pass's budget changes.** The table
above is the run on this page. Since then a `like` search, the hierarchy
walk, policies that end in errors and rows collected for a count or a sum
are charged in proportion to the time they take
([docs/incremental.md](incremental.md), "The step budget"), a decision ends
at the first policy that runs out, and a stored event is an object with a
fixed layout (`StoredEvent`). `probe-step-budget` on that tree (one full
run, load average 3.1 to 3.6): the decisions that ran out of steps came back
after at most 42 to 54 ms by the default evaluator and 4 to 76 ms by the
rescanning one. Three nested windows over logins from seven devices: 33.7 ms
(p50) at 3,000 events and 38.0 ms at 30,000 from the index, 61.2 and 58.2 ms
rescanning; over logins from one device 33.4 and 52.5 ms from the index,
39.2 and 38.2 rescanning. The open-session rows are denied in 3.9 to 10 ms
by the rescanning evaluator, which starts denying at 704 logins. The text of
the error is now `evaluation step budget exceeded`.

### The slowest decision the default options allow

`node --expose-gc bench/run.ts --only probe-budget-worst`

Not in the run on this page: the probe was added with the second security
pass, and the figures are one full run of it on that tree (load average 2.0
to 2.7; three runs agreed within 12% at the median). Where the table above
takes a few rules that used to run long, this one has a decision built to
spend the whole default budget on each kind of work that is charged, under
the default options throughout: the long-key cases fill one key until the
default limits refuse the next event (30,283 of these events, at
`maxWindowBytes`) and decide on it. Each case is decided 15 times on one
engine.

**The slowest decisions the default options allow: one built to spend the default step budget (500,000 steps) on each kind of charge**

| charge | case | history events | plan | decision median ms | min ms | max ms | first decision ms | outcome | ns a step |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `like` (a search between two wildcards) | 40 policies, each `like "*x…xy*"` (1,000 x) against 500 runs of 999 x and a z | 0 | no temporal condition | 109.5 | 108.9 | 118.6 | 118.6 | deny: policy 29: evaluation step budget exceeded | 219 |
| `like` (the two ends compared outright) | 400 policies, each `like "*a…ab"` (300 a) against a string of 500,000 a | 0 | no temporal condition | 1.210 | 1.090 | 1.410 | 1.330 | deny: policy 256: evaluation step budget exceeded | 2 |
| policy considered | 600,000 policies with no condition | 0 | no temporal condition | 68.44 | 66.07 | 81.11 | 81.11 | deny: policy 500000: evaluation step budget exceeded | 137 |
| policy that ends in an error | 20,000 policies, each an integer overflow | 0 | no temporal condition | 141.1 | 132.3 | 168.3 | 168.3 | deny: policy 12820: evaluation step budget exceeded (and 12,821 more errors) | 282 |
| Cedar expression node | 1,000 policies, each 24 clauses that are a sum of 25 terms | 0 | no temporal condition | 99.29 | 96.78 | 117.0 | 117.0 | deny: policy 392: evaluation step budget exceeded | 199 |
| hierarchy edge (one entity, many parents) | 70,000 policies `principal in Group::"g0"` with a condition, a principal with 15,000 parents | 0 | no temporal condition | 74.79 | 70.95 | 131.1 | 131.1 | deny: policy 69285: evaluation step budget exceeded | 150 |
| hierarchy edge (many entities) | 400 policies, each asking `in` of a different group of a chain of 5,000 | 0 | no temporal condition | 71.37 | 69.47 | 149.8 | 86.37 | deny: policy 101: evaluation step budget exceeded | 143 |
| comparing values (set members) | 40 policies, each `containsAll` over two sets of 10,000 strings | 0 | no temporal condition | 45.29 | 43.15 | 57 | 57 | deny: policy 25: evaluation step budget exceeded | 91 |
| comparing values (set equality) | 40 policies, each `==` of two sets of 10,000 strings | 0 | no temporal condition | 56.66 | 53.33 | 61.69 | 61.69 | deny: policy 25: evaluation step budget exceeded | 113 |
| comparing values (long strings) | 1,000 policies, each `==` of two equal strings of 240,000 characters | 0 | no temporal condition | 3.290 | 3.140 | 4.700 | 3.990 | deny: policy 526: evaluation step budget exceeded | 7 |
| comparing values (sets of sets, whose keys are sorted) | 150 policies, each `==` of two sets of 10 sets of 180 strings that share 120 characters | 0 | no temporal condition | 53.37 | 52.12 | 55.98 | 55.98 | deny: policy 29: evaluation step budget exceeded | 107 |
| comparing values (in a temporal condition) | a set of 600 strings compared with the set of each of 1,000 events | 1,000 | 1 indexed, 0 enumerating, 0 partial, 0 rescanned | 39.84 | 39.14 | 43.58 | 43.58 | deny: policy 1: evaluation step budget exceeded | 80 |
| events read across a long key (nested windows) | three nested 24h windows over logins from seven devices, from the index | 30,219 | 1 indexed, 0 enumerating, 0 partial, 0 rescanned | 44.60 | 42.47 | 66.83 | 66.83 | deny: policy 1: evaluation step budget exceeded | 89 |
| events read across a long key (nested windows, rescanning) | the same, with `incremental: false` | 30,219 | 0 indexed, 0 enumerating, 0 partial, 1 rescanned | 41.54 | 41.06 | 58.57 | 58.57 | deny: policy 1: evaluation step budget exceeded | 83 |
| rows collected (counts of distinct values) | eight counts of distinct values over 24h, from the index | 30,219 | 0 indexed, 8 enumerating, 0 partial, 0 rescanned | 84.99 | 83.93 | 98.02 | 98.02 | deny: policy 4: evaluation step budget exceeded | 170 |
| rows collected (counts of timepoints, rescanning) | four counts of calls over 24h, with `incremental: false` | 30,219 | 0 indexed, 0 enumerating, 0 partial, 4 rescanned | 160.5 | 157.7 | 192.4 | 178.3 | deny: policy 3: evaluation step budget exceeded | 321 |
| rows collected (counts of distinct values, rescanning) | four counts of distinct values over 24h, with `incremental: false` | 30,219 | 0 indexed, 0 enumerating, 0 partial, 4 rescanned | 154.0 | 151.4 | 184.5 | 153.3 | deny: policy 4: evaluation step budget exceeded | 308 |

**Ordinary workloads under the default options: decided or denied for budget, and at what cost**

| workload | history events | plan | decision median ms | max ms | outcome | steps | share of the default budget | policy load ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 policies `permit (principal in Group::"role<i>", …)`, a principal in 20 groups | 0 | no temporal condition | 0.320 | 1.920 | allow | 2,020 | 0.4% | 22.10 |
| 5,000 policies `permit (principal in Group::"role<i>", …)`, a principal in 20 groups | 0 | no temporal condition | 0.420 | 2.170 | allow | 10,020 | 2.0% | 61.91 |
| 5,000 policies `permit (principal in Group::"role<i>", …)`, a principal in 100 groups | 0 | no temporal condition | 0.540 | 2.680 | allow | 10,100 | 2.0% | 57.22 |
| 10,000 policies `permit (principal in Group::"role<i>", …)`, a principal in 50 groups | 0 | no temporal condition | 0.890 | 4.270 | allow | 20,050 | 4.0% | 130.9 |
| 20,000 policies `permit (principal in Group::"role<i>", …)`, a principal in 25 groups | 0 | no temporal condition | 2.010 | 9.060 | allow | 40,025 | 8.0% | 255.4 |
| 2,000 policies `permit (principal in Group::"role<i>", …)`, a principal in 250 groups | 0 | no temporal condition | 0.430 | 1.270 | allow | 4,250 | 0.8% | 25.73 |
| 10,000 policies `permit (principal in Group::"role<i>", …)`, a principal in 1,000 groups | 0 | no temporal condition | 1.740 | 7.390 | allow | 21,000 | 4.2% | 120.6 |
| a set of 200 strings compared with the set of each of 1,000 events | 1,000 | 1 indexed, 0 enumerating, 0 partial, 0 rescanned | 29.45 | 38.13 | allow | 401,005 | 80.2% | 1.380 |
| a set of 1,000 strings compared with the set of each of 200 events | 200 | 1 indexed, 0 enumerating, 0 partial, 0 rescanned | 28.98 | 30.65 | allow | 400,205 | 80.0% | 1.030 |
| a set of 300 strings compared with the set of each of 1,000 events | 1,000 | 1 indexed, 0 enumerating, 0 partial, 0 rescanned | 38.77 | 40.59 | deny: policy 1: evaluation step budget exceeded | more than 500,000 |  | 1.050 |
| a set of 1,500 strings compared with the set of each of 200 events | 200 | 1 indexed, 0 enumerating, 0 partial, 0 rescanned | 37.33 | 37.76 | deny: policy 1: evaluation step budget exceeded | more than 500,000 |  | 0.970 |
| one count of distinct values over 24h, from the index | 30,219 | 0 indexed, 1 enumerating, 0 partial, 0 rescanned | 25.60 | 30.42 | allow | 151,100 | 30.2% | 1.310 |
| one count of calls over 24h, with `incremental: false` | 30,219 | 0 indexed, 0 enumerating, 0 partial, 1 rescanned | 72.59 | 94.24 | allow | 241,850 | 48.4% | 1.040 |

- the slowest budget deny by the default evaluator: 141 ms at the median (168
  ms for the slowest single decision), 20,000 policies that each end in an
  error; by the rescanning evaluator 161 ms (192 ms), four counts over a day
  on the full key
- a step costs 2 to 321 ns in this run, whatever it is spent on
- the steps of the second table are found through `stepBudget`, the fewest
  under which the decision is not a budget deny
- [docs/incremental.md](incremental.md), "Choosing the default", has the
  three runs and what they say about the default

### `like` against hostile patterns

**Fixed pattern `*a*a*a*a*a*a*a*a*a*a*b`, input `a` x n (the input is what a caller controls)**

| input length | pattern length (source) | one decision ms (min of 3) | x previous | outcome |
| --- | --- | --- | --- | --- |
| 1,000 | 22 | 0.428 |  | evaluated: deny |
| 10,000 | 22 | 0.324 | 0.8x | evaluated: deny |
| 100,000 | 22 | 1.518 | 4.7x | evaluated: deny |
| 400,000 | 22 | 5.720 | 3.8x | evaluated: deny |
| 1,000,000 | 22 | 0.043 |  | refused, not evaluated: the event is larger than maxEventBytes (about 2000725 bytes; the limit is 1048576) |

**Pattern `*` + `a` x n/2 + `b`, input `a` x n (pattern and input grow together)**

| input length | pattern length (source) | one decision ms (min of 3) | x previous | outcome |
| --- | --- | --- | --- | --- |
| 1,000 | 502 | 3.433 |  | evaluated: deny |
| 2,000 | 1,002 | 13.53 | 3.9x | evaluated: deny |
| 4,000 | 2,002 | 53.41 | 3.9x | evaluated: deny |
| 8,000 | 4,002 | 213.8 | 4.0x | evaluated: deny |
| 16,000 | 8,002 | 854.4 | 4.0x | evaluated: deny |
| 32,000 | 16,002 | 1,713 | 2.0x | evaluated: deny: policy 0: temporal evaluation budget exceeded |

**Pattern `*` + `\*` x n/2 + `b`, input `*` x n (many escaped stars)**

| input length | pattern length (source) | one decision ms (min of 3) | x previous | outcome |
| --- | --- | --- | --- | --- |
| 250 | 252 | 1.230 |  | evaluated: deny |
| 500 | 502 | 7.435 | 6.0x | evaluated: deny |
| 1,000 | 1,002 | 52.13 | 7.0x | evaluated: deny |
| 2,000 | 2,002 | 411.3 | 7.9x | evaluated: deny |
| 4,000 | 4,002 | 2,989 | 7.3x | evaluated: deny |

With a fixed pattern the cost is linear in the input a caller controls (5.7
ms for 400,000 characters), and an input over `maxEventBytes` is refused
before anything is evaluated. The other two patterns are ones only a policy
author can write, since the pattern is policy text: 854 ms for one decision
at an input of 16,000 characters, a budget deny after 1.7 s at 32,000, and
with escaped stars 3.0 s for one decision at 4,000 characters that stayed
inside the step budget. `like` is charged one step per 256 turns of its
loop, and that does not bound it to a fraction of a second.

**Fixed since this run** (the second security pass, G-29). `like` cuts the
pattern at its wildcards and finds the pieces left to right, each by one
pass over the text, and is charged a step for every 32 characters a search
reads. `probe-like` on that tree, one decision, the minimum of three:

| case | sizes | before (tables above) | now |
| --- | --- | --- | --- |
| fixed pattern, input `a` x n | 1,000 to 400,000 | 0.43 to 5.7 ms | 0.16 to 0.49 ms; 1.0 ms at 1,000,000, which the larger default `maxEventBytes` now admits |
| pattern and input grow together | 1,000 to 32,000 | 3.4 ms to 854 ms, then a budget deny after 1.7 s | 0.06 to 0.08 ms, every one evaluated |
| many escaped stars | 250 to 4,000 | 1.2 ms to 3.0 s | 0.08 to 0.09 ms |

Time grows like n^0.82, n^0.16 and n^0.1 over the largest three sizes of each
case. The slowest `like` the default budget allows is in the table of the
section before this one: 109 to 113 ms to a budget deny.

### Deep nesting

**Deeply nested input: what comes back**

| input | depth | outcome | ms |
| --- | --- | --- | --- |
| policy: Cedar condition in d parentheses | 1,000 | RangeError (stack overflow): Maximum call stack size exceeded | 4.700 |
| policy: Cedar condition in d parentheses | 10,000 | RangeError (stack overflow): Maximum call stack size exceeded | 12.10 |
| policy: Cedar condition in d parentheses | 100,000 | RangeError (stack overflow): Maximum call stack size exceeded | 44 |
| policy: temporal condition in d parentheses | 10,000 | RangeError (stack overflow): Maximum call stack size exceeded | 6.500 |
| policy: temporal condition in d parentheses | 100,000 | RangeError (stack overflow): Maximum call stack size exceeded | 51.90 |
| policy: d nested `formerly within 1s` | 1,000 | RangeError (stack overflow): Maximum call stack size exceeded | 9.400 |
| policy: d nested `formerly within 1s` | 10,000 | RangeError (stack overflow): Maximum call stack size exceeded | 21.70 |
| policy: d nested `formerly within 1s` | 100,000 | RangeError (stack overflow): Maximum call stack size exceeded | 134.6 |

- loading a temporal condition wrapped in d parentheses grows like d^0.94 over the largest three depths measured
- 8 of 40 cases overflowed the JavaScript stack (a RangeError, which is catchable, but is not a DogwoodError and is not a depth limit)

Only policy text overflows the stack now: a Cedar condition in 1,000 or more
parentheses, a temporal condition in 10,000 or more, and `formerly` nested
1,000 deep. Events, trace lines, schemas, and chains of `!` and `&&` are
refused with a `DogwoodError` (the other rows of the generated table). Policy
text is the deployer's own input, not a caller's.

### The default retention limits

**Default retention limits with no `max_horizon`: where recording stops, and what a request gets afterwards**

| case | events offered | first refusal at position | reason | refused append p50 ms | request on | decision p50 ms | that decision |
| --- | --- | --- | --- | --- | --- | --- | --- |
| one key | 100,500 | 86,591 | history is full: the key's events would take more than maxWindowBytes (67108864 bytes) | 0.013 | that key | 0.011 | deny: history is full: the key's events would take more than maxWindowBytes (67108864 bytes) |
| one full key beside a small one | 100,500 | 86,591 |  |  | the small key | 0.067 | allow |
| 1,000 keys, round-robin | 100,500 | none refused |  |  | key 0 | 0.050 | allow |

- one key stops recording at event 86591 ("history is full: the key's events would take more than maxWindowBytes (67108864 bytes)"), and nothing is evicted without `max_horizon`; a request on that key then gets: deny: history is full: the key's events would take more than maxWindowBytes (67108864 bytes)
- with one key full, a request on another key gets: allow
- 100500 events spread over 1,000 keys are all recorded: the limits are per key

Since that run an event's size is the heap its stored copy holds, not an
estimate of its text (the security review's G-28: the old count was 2 to 14.8
times under the heap). The same probe on that code: one key of these events
stops recording at 22,234, with the same reason, and the other two rows are
unchanged. The limit is the same 64 MiB; what it counts is larger.

## 7. Reference implementation

`DOGWOOD_REPO=../dogwood DOGWOOD_WASM_DIR=<dir of @aws/dogwood-wasm> node --expose-gc bench/run.ts --only reference`

Two different comparisons, neither of them like for like.

**The reference CLI** replays a whole trace in a fresh process, so its time
includes process start, policy load and trace parsing. The figure that can be
compared is the cost of one more decision: the time with D requests at the
end of the history minus the time with one, divided by D - 1.

**Whole-trace replay in a fresh process: reference CLI (dogwood 1.3.0) against `node bench/replay-cli.ts`, typical 10-rule set, one key**

| history events | D | reference: history + 1 request (s) | reference: history + D requests (s) | reference: per added decision (ms) | dogwood-ts: history + 1 (s) | dogwood-ts: history + D (s) | dogwood-ts: per added decision (ms) | dogwood-ts in-process decision p50 (ms) | verdicts agreeing |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 200 | 0.017 | 0.082 | 0.328 | 0.359 | 0.432 | 0.368 | 0.164 | 200/200 |
| 1,000 | 200 | 0.054 | 0.403 | 1.752 | 0.481 | 0.514 | 0.163 | 0.149 | 200/200 |
| 10,000 | 100 | 0.486 | 4.226 | 37.77 | 2.432 | 2.020 | -4.154 | 0.174 | 100/100 |
| 100,000 | 20 | 5.358 | 24.67 | 1,017 | 5.310 | 4.496 | -42.83 | 0.091 | 20/20 |

- whole-trace times include process start, policy loading and trace parsing for both implementations (and Node start-up plus TypeScript stripping for dogwood-ts)
- "per added decision" is (time with D requests - time with 1 request) / (D - 1): start-up and history loading cancel, run-to-run noise does not
- every verdict line, including the determining rules, matched the reference

The reference's cost per decision grows with the history (0.33 ms at 100
events, 1,017 ms at 100,000), as the rescanning evaluator's does. For
dogwood-ts at 10,000 and 100,000 events the figure is negative: a decision
costs about 0.1 ms, and the difference between two whole-process runs of 2 to
5 seconds is smaller than their run-to-run noise. Read those cells as "too
small to measure this way"; the in-process column is the measurement.

**The wasm build** (`@aws/dogwood-wasm` 1.2.0, Apache-2.0, installed outside
this repository) is called in process, one call per event. It is version
1.2.0 and not the 1.3 of the pinned reference, it keeps every event, and
every call crosses the boundary between JavaScript and wasm.

**In-process, one call per event: @aws/dogwood-wasm@1.2.0 live authorizer against Engine.process, typical 10-rule set, default (principal-pinned) event schema, one key**

| history events | decisions (wasm / dogwood-ts) | wasm: load (ms) | wasm: append (µs/event) | wasm: decision p50 (ms) | wasm: p99 (ms) | dogwood-ts: load (ms) | dogwood-ts: append (µs/event) | dogwood-ts: decision p50 (ms) | dogwood-ts: p99 (ms) | verdicts agreeing |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 100 | 200 / 200 | 103.6 | 270.7 | 0.792 | 1.851 | 25.30 | 74.40 | 0.142 | 0.891 | 200/200 |
| 1,000 | 200 / 200 | 6.700 | 70.20 | 9.973 | 13.29 | 5.600 | 33.10 | 0.140 | 0.272 | 200/200 |
| 10,000 | 100 / 100 | 5.600 | 67.90 | 372.6 | 484.8 | 5.800 | 17.20 | 0.084 | 0.153 | 100/100 |
| 100,000 | 4 / 10 | 5.800 | 101.2 | 34,860 | 38,707 | 6.400 | 13.80 | 0.091 | 0.282 | 4/4 |

- at 100000 history events the wasm build completed 4 of 10 decisions in its share of the budget
- both engines receive the same events in the same order, one engine after the other in one process; converting each event to the wasm input shape is outside the timed call
- the first row of each load column includes one-time compilation (wasm instantiation, JIT warm-up)
- the wasm authorizer keeps every event (no horizon pruning) and crosses the JS/wasm boundary on every call; that boundary cost is part of what a Node host would pay
- every verdict, including the determining rules, matched the wasm build

## 8. Postgres store

    export "$(scripts/pg-test-cluster.sh start | tail -1)"
    node --expose-gc bench/run.ts --only postgres
    scripts/pg-test-cluster.sh stop

**What these numbers are.** The server is the throwaway cluster that
`scripts/pg-test-cluster.sh` makes for the tests: PostgreSQL 16.13 on the same
machine, reached over a unix socket, with `fsync = off` and
`full_page_writes = off`. A commit there waits for no disk and no
network. The figures are therefore the engine's and the `pg` driver's share
of a call plus the server's CPU: a floor for a production database, not a
prediction of one. A durable server adds its commit latency (typically a
fraction of a millisecond to several milliseconds) to every call, and a
remote one adds a network round trip for each statement (see "Statements per
decision / append"). Every result records the settings it found.

The database stamps events with its own clock, so a freshly loaded key lies
inside every window. "Indexed" is the engine as it comes: a per-process cache
of each key's decoded window, with the indexes kept on it. "Rescan" is
`cache: false`: every decision reads and decodes its key's whole window and
rescans it.

| Scenario | Size | Indexed p50 ms | Indexed p99 ms | Indexed per second | Rescan p50 ms | Rescan p99 ms | Rescan per second | Rescan / indexed p50 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| postgres-latency-100 | 100 x 1 | 1.019 | 2.228 | 919 decisions | 6.420 | 11.40 | 154 decisions | 6.3x |
| postgres-latency-1k | 1,000 x 1 | 0.768 | 1.315 | 1,230 decisions | 19.67 | 30.06 | 49 decisions | 25.6x |
| postgres-latency-10k | 10,000 x 1 | 0.834 | 1.980 | 1,113 decisions | 172.3 | 229.8 | 6 decisions | 206.5x |
| postgres-latency-100k | 100,000 x 1 | 0.872 | 2.033 | 1,046 decisions | 1,723 | 2,088 | 1 decisions | 1,976x |
| postgres-many-keys-c1 | 100 x 64, 1 in flight | 0.961 | 5.746 | 1,020 events | 2.645 | 4.558 | 850 events | 2.8x |
| postgres-many-keys-c4 | 100 x 64, 4 in flight | 1.276 | 7.040 | 2,763 events | 5.463 | 12.52 | 1,257 events | 4.3x |
| postgres-many-keys-c16 | 100 x 64, 16 in flight | 4.296 | 30.10 | 3,096 events | 16.61 | 37.28 | 1,205 events | 3.9x |
| postgres-many-keys-c64 | 100 x 64, 64 in flight | 18.34 | 108.4 | 2,970 events | 63.99 | 137.6 | 1,101 events | 3.5x |
| postgres-many-keys-c16-p4 | 100 x 64, 16 in flight from 4 processes | 3.509 | 31.11 | 3,447 events | 10.62 | 29.06 | 2,171 events | 3.0x |
| postgres-many-keys-c64-p4 | 100 x 64, 64 in flight from 4 processes | 15.97 | 111.5 | 2,826 events | 34.43 | 103.8 | 1,933 events | 2.2x |
| postgres-hot-key-c1 | 100 x 1, 1 in flight | 1.464 | 19.55 | 479 events | 19.41 | 42.22 | 154 events | 13.3x |
| postgres-hot-key-c4 | 100 x 1, 4 in flight | 4.695 | 15.93 | 746 events | 20.29 | 63.87 | 263 events | 4.3x |
| postgres-hot-key-c16 | 100 x 1, 16 in flight | 15.21 | 33.67 | 1,043 events | 50.17 | 108.8 | 316 events | 3.3x |
| postgres-hot-key-c64 | 100 x 1, 64 in flight | 59.03 | 85.22 | 1,058 events | 207.4 | 438.8 | 270 events | 3.5x |
| postgres-hot-key-c16-p4 | 100 x 1, 16 in flight from 4 processes | 81.23 | 167.9 | 233 events | 86.26 | 219.7 | 215 events | 1.1x |

| Scenario | Decisions | Decision p50 ms | p99 ms | max ms | Events/s | Append p50 ms | Append p99 ms | Decision after another engine wrote ms | Statements per decision / append | Allow / forbid / no permit / error |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| postgres-latency-100 | 500 | 1.019 | 2.228 | 3.189 |  | 0.774 | 1.145 | 17.41 | 5 / 5 | 201 / 266 / 33 / 0 |
| postgres-latency-100@rescan | 500 | 6.420 | 11.40 | 13.68 |  | 0.679 | 1.002 |  | 6 / 5 | 201 / 266 / 33 / 0 |
| postgres-latency-1k | 500 | 0.768 | 1.315 | 2.826 |  | 0.607 | 0.831 | 25.20 | 5 / 5 | 218 / 258 / 24 / 0 |
| postgres-latency-1k@rescan | 500 | 19.67 | 30.06 | 49.42 |  | 0.624 | 1.458 |  | 6 / 5 | 218 / 258 / 24 / 0 |
| postgres-latency-10k | 500 | 0.834 | 1.980 | 3.129 |  | 0.631 | 1.236 | 160.1 | 5 / 5 | 196 / 264 / 40 / 0 |
| postgres-latency-10k@rescan | 100 | 172.3 | 229.8 | 230.6 |  | 0.538 | 0.729 |  | 6 / 5 | 43 / 52 / 5 / 0 |
| postgres-latency-100k | 500 | 0.872 | 2.033 | 3.715 |  | 0.621 | 0.868 | 1,868 | 5 / 5 | 339 / 115 / 46 / 0 |
| postgres-latency-100k@rescan | 10 | 1,723 | 2,088 | 2,088 |  | 0.667 | 1.111 |  | 6 / 5 | 8 / 2 / 0 / 0 |
| postgres-many-keys-c1 | 1,006 | 0.961 | 5.746 | 13.42 | 1,020 | 0.716 | 3.876 |  |  | 564 / 287 / 155 / 0 |
| postgres-many-keys-c1@rescan | 1,006 | 2.645 | 4.558 | 6.327 | 850 | 0.616 | 1.201 |  |  | 564 / 287 / 155 / 0 |
| postgres-many-keys-c4 | 1,004 | 1.276 | 7.040 | 12.93 | 2,763 | 1.116 | 5.159 |  |  | 564 / 285 / 155 / 0 |
| postgres-many-keys-c4@rescan | 1,007 | 5.463 | 12.52 | 15.72 | 1,257 | 1.640 | 7.525 |  |  | 564 / 287 / 156 / 0 |
| postgres-many-keys-c16 | 995 | 4.296 | 30.10 | 50.27 | 3,096 | 4.033 | 20.96 |  |  | 567 / 276 / 152 / 0 |
| postgres-many-keys-c16@rescan | 1,006 | 16.61 | 37.28 | 45.49 | 1,205 | 10.99 | 27.70 |  |  | 562 / 289 / 155 / 0 |
| postgres-many-keys-c64 | 990 | 18.34 | 108.4 | 130.9 | 2,970 | 18.07 | 73.82 |  |  | 559 / 277 / 154 / 0 |
| postgres-many-keys-c64@rescan | 1,003 | 63.99 | 137.6 | 203.8 | 1,101 | 50.79 | 110.7 |  |  | 564 / 283 / 156 / 0 |
| postgres-many-keys-c16-p4 | 1,014 | 3.509 | 31.11 | 66.39 | 3,447 | 2.921 | 18.17 |  |  | 565 / 289 / 160 / 0 |
| postgres-many-keys-c16-p4@rescan | 1,002 | 10.62 | 29.06 | 51.04 | 2,171 | 4.454 | 21.02 |  |  | 563 / 287 / 152 / 0 |
| postgres-many-keys-c64-p4 | 1,004 | 15.97 | 111.5 | 161.5 | 2,826 | 15.40 | 88.00 |  |  | 566 / 284 / 154 / 0 |
| postgres-many-keys-c64-p4@rescan | 1,001 | 34.43 | 103.8 | 214.5 | 1,933 | 23.78 | 101.7 |  |  | 564 / 285 / 152 / 0 |
| postgres-hot-key-c1 | 251 | 1.464 | 19.55 | 28.41 | 479 | 1.158 | 15.33 |  |  | 143 / 79 / 29 / 0 |
| postgres-hot-key-c1@rescan | 251 | 19.41 | 42.22 | 63.57 | 154 | 1.208 | 11.07 |  |  | 143 / 79 / 29 / 0 |
| postgres-hot-key-c4 | 251 | 4.695 | 15.93 | 23.05 | 746 | 4.193 | 18.54 |  |  | 143 / 79 / 29 / 0 |
| postgres-hot-key-c4@rescan | 251 | 20.29 | 63.87 | 70.29 | 263 | 12.09 | 43.70 |  |  | 143 / 79 / 29 / 0 |
| postgres-hot-key-c16 | 251 | 15.21 | 33.67 | 36.36 | 1,043 | 14.64 | 27.68 |  |  | 143 / 79 / 29 / 0 |
| postgres-hot-key-c16@rescan | 251 | 50.17 | 108.8 | 121.3 | 316 | 44.63 | 104.2 |  |  | 143 / 79 / 29 / 0 |
| postgres-hot-key-c64 | 251 | 59.03 | 85.22 | 88.75 | 1,058 | 57.89 | 84.86 |  |  | 143 / 79 / 29 / 0 |
| postgres-hot-key-c64@rescan | 251 | 207.4 | 438.8 | 460.0 | 270 | 204.7 | 434.7 |  |  | 143 / 79 / 29 / 0 |
| postgres-hot-key-c16-p4 | 288 | 81.23 | 167.9 | 182.7 | 233 | 61.24 | 136.6 |  |  | 224 / 32 / 32 / 0 |
| postgres-hot-key-c16-p4@rescan | 288 | 86.26 | 219.7 | 244.0 | 215 | 65.68 | 166.5 |  |  | 224 / 32 / 32 / 0 |

- The settings this run found: fsync off, synchronous_commit on,
  full_page_writes off, shared_buffers 32MB, over a unix socket.
- **One caller, one key.** With the cache a decision takes 0.77 to 1.02 ms at
  p50 and at most 2.2 ms at p99 whether the key holds 100 or 100,000 events:
  five statements in one transaction. Without it the decision reads the
  window: 6.4, 19.7, 172 and 1,723 ms. A history-only append takes 0.6 to 0.8
  ms either way.
- **After another engine wrote to the key** this engine's copy is stale and
  the next decision reads the window again, once: 17, 25, 160 and 1,868 ms at
  100, 1,000, 10,000 and 100,000 events.
- **Many keys.** Throughput rises from 1,020 events a second with one call in
  flight to 2,763 with four and 3,096 with sixteen, and no further with
  sixty-four (2,970), where the calls queue for one Node thread: this is a
  closed loop at saturation, so the latencies at 16 and 64 in flight are
  mostly waiting. Four processes reach 3,447 with sixteen in flight.
- **One hot key.** Calls on a key are serialized, so more callers wait longer:
  p50 1.5 ms with one in flight and 59 ms with sixty-four, while throughput
  levels off at about 1,050 events a second (479 with one in flight).
- **One hot key from four processes** is the case the cache cannot help:
  every write by another process makes this one's copy stale. 233 events a
  second with the cache against 215 without, p50 81 ms. Route a key's traffic
  to one process.
- A stored event takes 629 bytes of table and index (10,000-event key).

## Proposed targets against what was measured

Proposals, on this machine under the load stated above. "Measured" is from
the run on this page.

| Proposed target | Measured | |
| --- | --- | --- |
| In memory, 1,000,000 events on a key, typical rules: p50 at most 0.2 ms, p99 at most 2 ms | p50 0.078 ms, p99 0.242 ms (windows of 1m to 24h); 0.076 / 0.219 (every window 1m); 0.069 / 0.183 (windows over the whole history). Slowest single decision 28.8 ms. | met |
| The same for aggregation-heavy rules | p50 1.62 ms, p99 7.67 ms | **not met** |
| 10,000 rules: decision p99 at most 10 ms | ten in scope: 0.43 ms (pinned), 0.54 ms (no pin); 200 in scope: 2.70 ms; the five-shape set, 10,000 without a pin: 1.33 ms, 5,000 pinned: 0.71 ms | met |
| 10,000 rules load in at most 2 s (5,000 where a pinned event schema admits no more) | five-shape set over 50 actions: 0.69 s for 5,000 pinned, 1.38 s for 10,000 without the pin; this suite's set, 10,000 over 50 actions: 1.92 s and 2.02 s; over 1,000 actions: 12.5 s, and 1.2 s since ([Open](#open), 3) | met over 50 actions, at the limit, in this run; met from 10 to 1,000 actions since |
| Postgres, concurrent writers: decision p99 at most 25 ms | many keys: 5.7 ms (1 in flight), 7.0 ms (4), 30.1 ms (16), 31.1 ms (16 from four processes), 108 ms (64); one hot key: 15.9 ms (4), 33.7 ms (16). Test cluster, no durable commit; machine shared. | met up to 4 in flight; **not met** at 16 and above, where the loop is saturated |
| A decision that runs out of steps is denied within 50 ms | default evaluator: 98.5 to 261.6 ms (slowest decision of each case that ran out); rescanning: 19.1 to 113.0 ms. Since the second security pass, on these cases: 41.7 to 53.5 ms and 4.4 to 76.1 ms; the worst decision the default options allow (`probe-budget-worst`): 141 ms at the median, 168 ms at the slowest | **not met** |
| Single-digit-millisecond p99 for typical rules on large histories (BRIEF.md) | 0.24 ms at 1,000,000 events | met |

The Postgres row needs a decision about what it is a target for. At sixteen
calls in flight from one process the engine is at the throughput one Node
thread gives it, and latency there is queueing; a p99 target belongs with an
offered load below saturation, which these closed-loop scenarios do not
measure.

## Open

Four costs that are not what they should be, each with the command that
shows it. The tables of 1 to 3 are from
`bench/results/2027-01-02-8c9e911-open-findings.md`, written by

    node --expose-gc bench/run.ts --only probe-rescan-read,probe-load-actions,probe-aggregate-rules

on main at `888b1e7` plus this suite, on the machine above, with a load
average of 8.5 / 10.4 / 9.2 at the start and 6.8 / 9.4 / 9.2 at the end. The other
figures are from the run on this page.

### 1. A count of distinct values costs what its window holds

`node --expose-gc bench/run.ts --only history-aggregate`, and rule by rule
`node --expose-gc bench/run.ts --only probe-aggregate-rules`

The aggregation-heavy set is the one family whose decisions cost more on a
larger key with the default evaluator. In the run on this page:

| Scenario | Size | Indexed p50 ms | Indexed p99 ms | Rescan p50 ms |
| --- | --- | --- | --- | --- |
| history-aggregate-100 | 100 x 1 | 0.103 | 0.341 | 0.602 |
| history-aggregate-1k | 1,000 x 1 | 0.306 | 1.542 | 4.428 |
| history-aggregate-10k | 10,000 x 1 | 1.077 | 3.314 | 54.68 |
| history-aggregate-100k | 100,000 x 1 | 1.212 | 3.379 | 388.8 |
| history-aggregate-1M | 1,000,000 x 1 | 1.622 | 7.668 | 431.6 |

Rule by rule, each aggregation rule of that set beside one plain permit, and
its count of distinct values over a day as well:

**Default evaluator: one plain permit and one aggregation rule, decision p50 ms by the number of events on the key (one a second, so a window holds at most its length in seconds)**

| aggregate | window | plan | 1,000 events | 10,000 events | 100,000 events | 300,000 events | p99 at 300,000 | largest / smallest p50 | last step (300,000 / 100,000) | denied with an error, of all decisions |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| none: the permit alone |  | no temporal condition | 0.080 | 0.071 | 0.053 | 0.056 | 0.228 | 1.5x | 1.1x | 0 of 1200 |
| count of calls | 1m | indexed | 0.055 | 0.045 | 0.047 | 0.048 | 0.115 | 1.2x | 1.0x | 0 of 1200 |
| count of calls | 1h | indexed | 0.046 | 0.029 | 0.029 | 0.029 | 0.055 | 1.6x | 1.0x | 0 of 1200 |
| count of calls | 1d | indexed | 0.026 | 0.044 | 0.028 | 0.028 | 0.085 | 1.7x | 1.0x | 0 of 1200 |
| count of approvals | 1h | indexed | 0.038 | 0.025 | 0.025 | 0.028 | 0.052 | 1.5x | 1.1x | 0 of 1200 |
| count of approvals | 1d | indexed | 0.026 | 0.024 | 0.024 | 0.024 | 0.046 | 1.1x | 1.0x | 0 of 1200 |
| sum of an amount | 1h | indexed | 0.028 | 0.028 | 0.031 | 0.031 | 0.068 | 1.1x | 1.0x | 0 of 1200 |
| sum of an amount | 1d | indexed | 0.026 | 0.025 | 0.025 | 0.028 | 0.056 | 1.1x | 1.1x | 0 of 1200 |
| count of distinct invoices | 1m | indexed | 0.050 | 0.044 | 0.050 | 0.043 | 0.092 | 1.2x | 0.9x | 0 of 1200 |
| count of distinct invoices | 1h | indexed | 0.214 | 0.846 | 0.632 | 1.049 | 6.272 | 4.9x | 1.7x | 0 of 1200 |
| count of distinct invoices (the 1h rule with its window changed) | 1d | indexed | 0.282 | 3.438 | 32.59 | 36.15 | 75.83 | 128.0x | 1.1x | 0 of 1200 |

- **Counts of timepoints and sums do not grow**: 0.024 to 0.055 ms at every size
  and window. They are answered from the index without visiting events
  (`range-count` and `prefix-sum` in [docs/incremental.md](incremental.md)).
- **A count of distinct values visits every event in its window that matches
  its pattern** (`count for (inv: String). where (formerly within W
  P{ input.invoice: inv, callerPrincipal: principal })`). On a key of 100,000
  events a decision costs 0.050 ms with a window of a minute, 0.632 ms with an
  hour and 32.6 ms with a day, which by then holds 86,400 events; at 300,000
  events the day costs 36.2 ms at p50 and 75.8 ms at p99.
- **It follows the window, not the key.** The hour is 0.846, 0.632 and 1.05 ms at
  10,000, 100,000 and 300,000 events, and the day 32.6 and 36.2 ms at 100,000 and
  300,000: once the key is longer than the window, the cost no longer follows
  the key. That is the growth of the `history-aggregate` rows from
  100 to 10,000 events: the set's widest distinct count is over an hour,
  which is full at 3,600. The smaller rise after that, from 1.1 ms at 10,000
  events to 1.6 ms at 1,000,000, is not explained by this probe, which stops
  at 300,000.
- **The plan report does not show it.** `engine.plan()` calls these
  conditions indexed, which is what they are by its meaning (the loop visits
  only the events its driver names) and says nothing of how many those are.
- No decision of the probe was denied with an error: the day-long count is
  inside the default step budget at these sizes.
- **What a fix would move**: the last two rows of this table, and the
  `aggregate-10k-over-100` ratio of [the CI check](#the-ci-check) (recorded
  at 11.7x), whose baseline would then be recorded again.

**Since this run: the plan says so, and the work is charged; the cost is
the same.** `engine.plan()` now reports such a condition as `enumerating`
(`summary.enumerating`; the operator's access is `enumerate`): every loop
reads an index, and a count or a sum reads every matching event of its
window. 189 of the 986 conditions in the reference corpora are. Each row
collected is charged 4 steps on top of its node (a row takes 1.5 to 3
microseconds, and was one step), so the day-long count takes 432,005 steps
of the default 500,000 where it took 86,405: it is still decided, and a
second one on the same request would not be. The probe on that tree (one
full run, load average 3.1 to 3.6):

| aggregate | window | plan | 1,000 events | 10,000 events | 100,000 events | 300,000 events | p99 at 300,000 | denied with an error, of all decisions |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| count of distinct invoices | 1m | enumerating | 0.052 | 0.051 | 0.038 | 0.031 | 0.054 | 0 of 1200 |
| count of distinct invoices | 1h | enumerating | 0.159 | 0.497 | 0.450 | 0.649 | 3.900 | 0 of 1200 |
| count of distinct invoices (the 1h rule with its window changed) | 1d | enumerating | 0.163 | 2.015 | 26.86 | 26.67 | 50.69 | 0 of 1200 |

The other rows report `indexed` as before and take 0.020 to 0.046 ms. The
lower times are the stored-event change (section 2 of this list) and a
quieter machine; nothing was done to the count itself. Making it a lookup
is described under "Limits" in [docs/incremental.md](incremental.md) and is
not built.

### 2. The rescanning evaluator reads every event of the key on each decision, and a stored event is slow to read

`node --expose-gc bench/run.ts --only probe-rescan-read`, and against another
commit `node bench/rescan-ab.ts <that commit's src> src`

With `incremental: false`, a decision that has any temporal condition costs a
fixed amount for each event stored on the key, whatever its windows hold. One
key, every window one minute (60 events):

**Rescanning evaluator (`incremental: false`, step budget lifted), one key, every window one minute (60 events): one decision**

| events on the key | rules | decision p50 ms | max ms | ns per stored event (p50 / events) | first verdict |
| --- | --- | --- | --- | --- | --- |
| 10,000 | one plain Cedar rule (no temporal condition) | 0.071 | 1.793 | 7 | deny |
| 10,000 | that rule and one `formerly within` | 0.308 | 2.976 | 31 | allow |
| 10,000 | that rule and one `count` | 0.384 | 1.862 | 38 | deny |
| 10,000 | that rule and one `since` | 0.259 | 1.227 | 26 | deny |
| 10,000 | the typical ten-rule set | 0.775 | 2.150 | 78 | deny |
| 100,000 | one plain Cedar rule (no temporal condition) | 0.040 | 0.163 | 0 | deny |
| 100,000 | that rule and one `formerly within` | 8.043 | 11.29 | 80 | allow |
| 100,000 | that rule and one `count` | 10.30 | 13.17 | 103 | deny |
| 100,000 | that rule and one `since` | 8.772 | 11.13 | 88 | deny |
| 100,000 | the typical ten-rule set | 10.94 | 13.32 | 109 | deny |
| 1,000,000 | one plain Cedar rule (no temporal condition) | 0.062 | 0.195 | 0 | deny |
| 1,000,000 | that rule and one `formerly within` | 114.3 | 116.3 | 114 | allow |
| 1,000,000 | that rule and one `count` | 133.3 | 142.8 | 133 | deny |
| 1,000,000 | that rule and one `since` | 122.9 | 148.2 | 123 | deny |
| 1,000,000 | the typical ten-rule set | 77.44 | 86.66 | 77 | allow |

- **At 100,000 events every rule set with a temporal condition costs 8.04 to
  10.9 ms a decision**, one rule or ten, and 0.040 ms with none: 80 to 109 ns for
  each stored event. At 1,000,000 events, 77.4 to 133 ms.
- **It is one pass over the key.** Before it evaluates a window the
  rescanning evaluator establishes that the key's timestamps are in order,
  by reading `ts` of every event and the one before it (`Monitor.ordered` in
  `src/temporal.ts`; the key's index tells the default evaluator instead).
  Windows are then found by bisection, which is why ten rules cost what one
  does.
- **A stored event is slow to read.** Since the engine hardening a stored
  event is an object without a prototype (`{ __proto__: null, ... }` in
  `src/snapshot.ts`). The control below reads one field of every object of
  an array, with no engine code:

**Control, no engine code: reading `ts` from every object of an array, built as a plain object and as `{ __proto__: null, ... }` with the same nine fields**

| objects | plain: ns per object (min of 7 passes) | no prototype: ns per object | no prototype / plain |
| --- | --- | --- | --- |
| 100,000 | 1.400 | 29.90 | 22.0x |
| 1,000,000 | 10 | 29 | 2.9x |

On 100,000 objects a field of an object without a prototype takes 29.9 ns to
read against 1.4 ns for a plain object's (22.0x); on 1,000,000, where memory
dominates both, 29.0 against 10.0 ns. The pass makes two such reads for each
event.

**Against the commits before.** The suite is bound to this tree's API, so
`bench/rescan-ab.ts` times the same key through the rescanning evaluator of
other source trees:

    git worktree add /tmp/before-hardening 501904c
    git worktree add /tmp/after-hardening 53320c4
    node bench/rescan-ab.ts /tmp/before-hardening/src /tmp/after-hardening/src src
    node bench/rescan-ab.ts --windows mixed /tmp/before-hardening/src /tmp/after-hardening/src src

Decision p50 in ms over 21 decisions, one key of 100,000 events (load average
6.78 / 9.43 / 9.24 when the two began and 6.83 / 8.98 / 9.09 when they ended;
single runs, good to about a factor of two).

Every window one minute:

| rules | before the engine hardening (`501904c`) | after it, before incremental evaluation (`53320c4`) | this tree | this tree / before |
| --- | --- | --- | --- | --- |
| one plain Cedar rule (no temporal condition) | 0.043 | 0.072 | 0.087 | 2.0x |
| that rule and one `formerly within` | 1.287 | 12.8 | 9.736 | 7.6x |
| that rule and one `count` | 0.741 | 12.5 | 7.921 | 10.7x |
| that rule and one `since` | 0.901 | 12.3 | 7.708 | 8.6x |
| the typical ten-rule set | 2.042 | 50.2 | 8.703 | 4.3x |

Windows of one minute to 24 hours, as in the typical set:

| rules | before the engine hardening (`501904c`) | after it, before incremental evaluation (`53320c4`) | this tree | this tree / before |
| --- | --- | --- | --- | --- |
| one plain Cedar rule (no temporal condition) | 0.045 | 0.074 | 0.087 | 1.9x |
| that rule and one `formerly within` | 2.534 | 13.9 | 10.6 | 4.2x |
| that rule and one `count` | 4.955 | 16.9 | 10.9 | 2.2x |
| that rule and one `since` | 9.913 | 20.9 | 18.1 | 1.8x |
| the typical ten-rule set | 125 | 179 | 151 | 1.2x |

- The engine hardening (`6fd2318`, between the first two columns) made one
  rule over a one-minute window 10 to 17 times as slow, and the ten rules
  together 25 times (2.042 ms to 50.2 ms): each rule made its own pass over the
  key, and each read became slower.
- Incremental evaluation (`352b268`) replaced those passes with the one
  above, so the ten rules now cost what one does: 8.703 ms, 4.3 times what they
  cost before the hardening, and one rule 8 to 11 times.
- With the typical set's own windows the ten rules together cost 125, 179 and
  151 ms on the three trees: 1.2 times now what they cost before the
  hardening, which single runs on this machine cannot tell from no change.
  There the time goes to evaluating what is in the windows; each rule alone
  carries the same pass as above.
- **What a fix would move**: the first table of this section (a decision near
  its "no temporal condition" row at every size), and with it the `@rescan`
  rows of `history-short-*` in section 1.
- **Whom it costs**: an engine built with `incremental: false`. The default
  evaluator is told the order by the key's index and makes no such pass
  (`history-short-*`: flat).

**Fixed since this run.** A stored event is now an instance of a class with
its fields at fixed places, whose prototype object is empty, frozen and has
no prototype itself (`StoredEvent` in `src/snapshot.ts`, `bare` in
`src/own.ts`): a field an event lacks is still undefined whatever
`Object.prototype` holds, and a read is a load from a fixed place. The tables
above are the run before that change. `bench/rescan-ab.ts` on the tree before
the engine hardening (`6fd2318^`), on main before the change (`f09cbcc`) and
on the tree with it, decision p50 in ms, one key of 100,000 events (single
runs, load average 5 to 8):

| rules, every window one minute | before the engine hardening | main before the change | with the change |
| --- | --- | --- | --- |
| one plain Cedar rule (no temporal condition) | 0.043 | 0.082 | 0.084 |
| that rule and one `formerly within` | 1.190 | 8.342 | 0.479 |
| that rule and one `count` | 0.837 | 8.189 | 0.813 |
| that rule and one `since` | 1.009 | 8.152 | 0.553 |
| the typical ten-rule set | 2.746 | 9.044 | 1.033 |

| rules, windows of one minute to 24 hours | before the engine hardening | main before the change | with the change |
| --- | --- | --- | --- |
| one plain Cedar rule (no temporal condition) | 0.048 | 0.087 | 0.109 |
| that rule and one `formerly within` | 2.403 | 12.6 | 2.166 |
| that rule and one `count` | 5.263 | 12.5 | 5.156 |
| that rule and one `since` | 10.3 | 17.2 | 10.1 |
| the typical ten-rule set | 132 | 154 | 139 |

`probe-rescan-read` on the tree with the change: 0.57 ms for one `formerly
within` rule at 100,000 events and 1.3 ms for the ten rules (6 and 13 ns for
each stored event, where the first table of this section has 80 to 109). A
stored event also takes about 350 bytes less heap than in the memory figures
above.

### 3. Policy load time was proportional to rules times actions (fixed since)

`node --expose-gc bench/run.ts --only probe-load-actions`

The same 10,000 rules, spread over more and more actions; and ten rules under
a schema that declares many actions:

**Policy load time (`new Engine`) against the number of actions in the Cedar schema**

| rules | actions declared | rules per action | policy text KB | schema text KB | load ms (min of 3) | x previous row |
| --- | --- | --- | --- | --- | --- | --- |
| 10,000 | 10 | 1,000 | 1,994 | 2 | 1,001 |  |
| 10,000 | 50 | 200 | 2,004 | 8 | 1,367 | 1.4x |
| 10,000 | 200 | 50 | 2,012 | 28 | 2,724 | 2.0x |
| 10,000 | 500 | 20 | 2,016 | 70 | 5,877 | 2.2x |
| 10,000 | 1,000 | 10 | 2,018 | 139 | 16,125 | 2.7x |
| 10 | 1 | 10 | 2 | 1 | 2.500 |  |
| 10 | 1,000 | ten on one action, the rest unused | 2 | 139 | 54.60 |  |

- **With the rules fixed, load time grows in proportion to the number of
  actions, or a little faster**: 1.0 s over 10 actions, 2.7 s over 200, 5.9 s
  over 500 and 16.1 s over 1,000, which is 15.3 ms for each action more, or 1.5
  microseconds for each rule and action (an exponent of 1.09 over the last
  three rows). The last of these sets is
  `rules-wide-10k`, which loaded in 12.5 s in the run on this page: the
  figure at 1,000 actions moves by that much between runs on this machine.
- **It is not the schema alone.** Ten rules under a schema that declares
  1,000 actions load in 54.6 ms, against 2.5 ms under one action: a declared
  action costs about 0.05 ms by itself, and the rest is paid for each rule.
- **So a policy set whose actions grow with its rules loads in quadratic
  time.** The `rules-wide` sets of section 2 put ten rules on each action:
  258 ms for 1,000 rules over 100 actions, 3.1 s for 5,000 over 500 and
  12.5 s for 10,000 over 1,000. The import commit loaded that last set in 2.8 s, before
  the type checker.
- **What a fix would move**: the "x previous row" column towards 1, and the
  load times of `rules-wide-5k` and `rules-wide-10k`. The proposed target is
  10,000 rules in 2 s; over 1,000 actions it is missed by a factor of 6 to
  8.

**Since then.** Cedar checks a policy in every request environment (each
action, times the principal and resource types it applies to). The type
checker now checks it once for all the environments that check cannot tell
apart (`src/typecheck-envs.ts` says why no verdict or finding can differ), and
the rules on temporal conditions are checked once for the actions alike in
all they read. The same probe on the tree before the change and the tree with
it, three runs of each, alternated, at a load average of 7 to 9 from other
work (median of the three):

| rules | actions declared | load ms, before | load ms, now |
| --- | --- | --- | --- |
| 10,000 | 10 | 1,239 | 1,163 |
| 10,000 | 50 | 1,702 | 1,021 |
| 10,000 | 200 | 3,533 | 1,097 |
| 10,000 | 500 | 7,365 | 1,112 |
| 10,000 | 1,000 | 13,879 | 1,180 |
| 10 | 1 | 2.0 | 1.6 |
| 10 | 1,000 | 50.5 | 38.3 |

- Load time no longer follows the number of actions: the exponent over the
  last three rows is 0.05.
- What is left is paid for each rule (parsing is the largest part of it), and
  for each declared action once (the last row: reading the schema).
- **Where the time still follows the actions**: a policy that the actions'
  contexts do tell apart is checked once for each different context it reads,
  and a policy with a finding is checked in every environment, because each
  finding names its action. A set with a finding does not load.

### 4. A decision that runs out of steps takes longer on a longer history

`node --expose-gc bench/run.ts --only probe-step-budget`

The step budget is a count of steps (500,000 by default), and a decision
that exhausts it should take the same time whatever the key holds. It does
not: in the table of [section 6](#a-decision-that-runs-out-of-steps), three
nested 24-hour windows over logins from seven devices are denied for budget
after 89 ms (p50) on a key of 3,000 events and after 242 ms on one of 30,000
by the default evaluator, and the slowest such decision took 262 ms. The
same rule over logins from one device is denied after 152 and 147 ms, and
the rescanning evaluator denies all four cases in 78 to 83 ms. So some of
what the default evaluator does for this rule on a longer key is not charged
as steps, or is charged less than it costs. The proposed target of 50 ms for
a budget deny is met by neither evaluator on this rule. `probe-step-budget`
is the measure: the "decision p50 ms" and "max ms" of the rows whose outcome
is a budget deny.

**Since this run: nothing was uncharged; a stored event was slow to read,
and is not now.** The same decision under `stepBudget: 1` is denied in 0.04
ms at 3,000 and at 30,000 events, so no work precedes the first charge, and
the steps are the same at both sizes. What differs is the time a step takes
when it reads an event: on a long key the events a loop reads are spread
over the heap (cache and TLB misses), and each read of a field of a stored
event was a hash lookup until stored events got a fixed layout (2 above).
The rule of this section, time to the budget deny at the median of five,
three runs each, the tree before that change and the tree with it
alternated at a load average of 2 to 2.5:

| events on the key | default evaluator, before | default evaluator, now | rescanning, before | rescanning, now |
| --- | --- | --- | --- | --- |
| 3,000 | 40 to 43 ms | 32 to 34 ms | 50 to 52 ms | 43 to 46 ms |
| 30,000 | 75 to 97 ms | 46 to 60 ms | 50 to 52 ms | 42 to 43 ms |
| 140,000 | 105 to 111 ms | 83 to 86 ms | 48 to 52 ms | 33 to 36 ms |

(`probe-step-budget` on the new tree has 33.7 ms at 3,000 and 38.0 ms at
30,000 for the default evaluator: section 6.) The default evaluator's deny
still takes 1.4 to 1.8 times as long at 30,000 events as at 3,000: what is
left is where the events lie, not how one is read. The "before" column is
much lower than the 89 and 242 ms above because the machine was quieter;
this decision is among the most sensitive to load. On this rule the 50 ms
target is now met at 3,000 events by both evaluators and at 30,000 by the
rescanning one, where the default evaluator takes 46 to 60 ms. It is not
met by the worst decision: section 6, "The slowest decision the default
options allow".

## Earlier findings

The first baseline, on the import commit, reported seven worst cases, and the
re-baseline before incremental evaluation three more. Where each stands on
this commit, by measurement:

| | Finding, as first reported | Now | Measured here |
| --- | --- | --- | --- |
| 1 | The step budget bounded steps, not time: one deny took 35.7 s at 16,000 events | **fixed** | The same rule at 2,000 to 64,000 events is decided in 0.05 to 0.10 ms (p50) by the default evaluator, and denied for budget after 28 to 58 ms by the rescanning one (`probe-step-budget`, second case). What is left is the 50 ms target above; in one case the deny takes longer on a longer history (89 ms at 3,000 events, 242 ms at 30,000, p50), so a step is still not a fixed amount of time. |
| 2 | A legitimate long session was denied for budget from 2,236 logins | **fixed** for the default evaluator | Still decided with 64,000 logins and no logout; `node bench/budget-cliff.ts` puts this engine's answer at 4,000 logins beside the reference CLI's, and both allow. The rescanning evaluator now denies from 706 (the default budget went from 5,000,000 to 500,000 steps). |
| 3 | `historyLimit` was one limit for all keys, and permanent | **changed** | Limits are per key; a full key does not affect another. A key of these events stops recording at 86,591 (64 MiB, before the 100,000-event limit) and denies every request until events leave it, which without `max_horizon` is never (`probe-history-limit`); at 22,234 since sizes are counted as heap, section 6). |
| 4 | `like` took quadratic to cubic time | **partly fixed** in the run on this page; **fixed** since | Steps are charged and a fixed pattern is linear in the input. A pathological pattern still cost 3.0 s for one decision inside the budget in this run (`probe-like`); since the second security pass the same decision takes 0.09 ms, and the slowest `like` the budget allows 0.11 s (section 6). |
| 5 | Deep nesting overflowed the stack | **fixed** for events, trace lines, schemas and operator chains; **open** for policy text | 8 of 40 cases overflow, all of them policy text (`probe-nesting`). |
| 6 | Policy load time grew with the square of the number of actions | **open, and slower** | 12.5 s for 10,000 rules over 1,000 actions (2.8 s on the import commit), 1.9 s over 50 actions (`rules-wide-10k`, `rules-wide-10k-50actions`). It is proportional to rules times actions: [Open](#open), 3 (`probe-load-actions`). |
| 7 | A decision's cost followed the history of every key: 417 ms on a small key among 10,000 | **fixed** | 0.22 ms (`keys-10kx100`). |
| 8 | A short window did not bound the cost | **fixed** by the default evaluator | `history-short-*`: flat. Still true of the rescanning evaluator (105 ms at 1,000,000 events). |
| 9 | Every Postgres decision read its key's whole window | **fixed** by the window cache | `postgres-latency-*`: flat. It remains with `cache: false` and for the first decision after another process wrote to the key. |
| 10 | Scanning stored events became slower with the engine hardening | **open** | [Open](#open), 2 (`probe-rescan-read`, `bench/rescan-ab.ts`). It costs the rescanning evaluator only. |

Found by this suite since, and stated under [Open](#open): a count of
distinct values costs what its window holds (1), and a decision that runs out
of steps takes 99 to 262 ms, longer on a longer key (4). Also new: one key
written to from several processes gets nothing from the Postgres window cache
(section 8).

## The CI check

`npm run bench:ci` runs the quick matrix and then the scaling-shape check
(`bench/lib/shape.ts`); the `bench` job in `.github/workflows/ci.yml` runs
exactly that, after the step every job with a pinned Node has, which checks
the installed Node and npm by their content. The Postgres scenarios report
themselves as skipped there.

**What it checks.** Ratios between two figures of the same run, so that a
slow or busy runner moves both sides together:

| Check | Ratio of | Recorded (lowest to highest over 12 runs) | Limit |
| --- | --- | --- | --- |
| `mixed-100k-over-100` | typical rules: decision p50 on a key of 100,000 events over one of 100 | 1.16x (1.03 to 1.31) | 3.49x |
| `mixed-10k-over-100` | typical rules: 10,000 events over 100 | 1.11x (0.965 to 1.37) | 3.32x |
| `short-10k-over-100` | one-minute windows: 10,000 events over 100 | 1.09x (0.974 to 1.34) | 3.28x |
| `long-10k-over-100` | windows over the whole history: 10,000 events over 100 | 1.06x (0.875 to 1.37) | 3.18x |
| `aggregate-10k-over-100` | counts, sums and distinct counts: 10,000 events over 100 | 11.7x (8.15 to 13.4) | 35.1x |
| `rules-1k-over-100` | decision p50 under 1,000 rules over 100 rules (ten in scope either way) | 0.994x (0.905 to 1.07) | 2.98x |
| `keys-100-over-1` | a key of 100 events among 100 keys over the same key alone | 1.35x (1.1 to 1.77) | 4.05x |
| `load-1k-over-100` | load time of 1,000 rules over 100 rules (ten times the text) | 10.3x (8.73 to 13) | 31x |

A check fails when the run's ratio is above the limit, which is the recorded
median times the tolerance of 3. It also fails when the two evaluators
disagree on a verdict in any scenario pair, and when a scenario it needs is
missing or did not finish. There is no threshold in milliseconds, and a
uniform slowdown (every decision twice as slow at every size) is invisible to
it by design: `node bench/compare.ts <before.json> <after.json>` on two runs
from one machine is the tool for that.

**Why a tolerance of 3.** The baseline is the median of each ratio over 12
quick runs on one commit, made while the machine carried a load average of 9
to 19; the table above has the lowest and highest value each ratio took. The
highest was 1.31 times its median (the key-count ratio). Six more runs pinned
to two cores that two busy loops were also pinned to, and two on Node 26.15,
were checked against it: all 20 runs pass, and so does the full run on this
page. A tolerance of 3 leaves more than a factor of two above the worst seen
in the recording, and the regressions the check exists for move a ratio by
tens to a hundred times (below). If a ratio on GitHub's runners sits persistently above
twice its recorded value, record the baseline again from runs made there
rather than raising the tolerance.

**It fails when it should.** Each was run twice on this machine, with
`node --expose-gc bench/run.ts --quick --only history-,rules-wide,keys- --shape bench/shape-baseline.json`:

| Injected | Result | What failed |
| --- | --- | --- |
| `BENCH_INJECT_RESCAN=1`: every engine is built with `incremental: false`, as if the indexes had stopped being used | exit 1 in 156 s and in 196 s, no second attempt | the first time `mixed-10k-over-100` at 80.3x against a limit of 3.32x, and three more checks because the large scenarios no longer finished inside their budgets; the second, under more load, `short-10k-over-100` at 6.45x against 3.28x, and four checks for scenarios that did not finish |
| `BENCH_INJECT_QUADRATIC=1`: every decision also spins for 0.1 ns times the square of the events seen | exit 1 in 185 s and in 183 s, no second attempt | six checks both times, among them `mixed-10k-over-100` at 123x and 109x against 3.32x and `keys-100-over-1` at 120x and 106x against 4.05x |
| none | exit 0: 20 of 20 quick runs, and the full run | |

**Reading the job's log.** The last table printed is the check: one row per
ratio with this run's value, the recorded one and the limit. On a healthy run
the size ratios are near 1 (the aggregation-heavy one near 12) and the load
ratio near 10. If a row fails by less than twice its limit the scenarios
behind it are run again, up to twice, and the log says `attempt 2 of 3`; a
larger failure counts at once. The job pins Node 24.24.0, which is not
installed on the machine these figures come from: the check was run there on
Node 22.19 and 26.15 only.

**The first run on GitHub's runner**, as the orchestrator reported it from
pull request #22: the `bench` job passed on its first attempt in 1 min 36 s
on Node 24.24.0, and the toolchain digests matched. Its ratios were 0.77x to
1.02x for the six size checks, 6.44x for the aggregation-heavy one and 9.05x
for the load check, against limits of 2.98x to 4.05x, 35.1x and 31x.

**Recording the baseline again**, after a change that is meant to alter a
ratio:

    for i in $(seq 12); do node --expose-gc bench/run.ts --quick --only history-,rules-wide,keys- --out /tmp/shape-$i.json; done
    node bench/compare.ts --record-shape bench/shape-baseline.json /tmp/shape-*.json

It prints each ratio's median with the lowest and highest seen.

## What was not measured

- **An idle machine.** Every figure was taken with other work running.
- **GitHub's runners and Node 24, more than once.** The shape check has run
  there one time (above); the baseline it compares with was recorded on this
  machine.
- **A durable or remote Postgres**, and any PostgreSQL but 16.13. The Postgres
  figures leave out the commit's wait for the disk and every network round
  trip.
- **Postgres below saturation.** The writer scenarios are closed loops; none
  offers a fixed load and reads the latency at it.
- **Information providers.** No scenario's policies call one.
- **`processAsync`** with the in-memory store, and several engines sharing
  one store.
- **The wasm build at the pinned language version.** 1.2.0 is what npm has.
- **A uniform slowdown in CI.** The shape check cannot see one.
