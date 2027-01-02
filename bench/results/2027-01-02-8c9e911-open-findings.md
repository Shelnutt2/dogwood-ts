# dogwood-ts benchmark results (full)

|  |  |
| --- | --- |
| Date | 2027-01-02T04:27:08.243Z |
| Commit | 8c9e91168f12 |
| CPU | AMD Ryzen 5 3600X 6-Core Processor, 12 logical cores |
| RAM | 31.2 GB (15.5 GB free at start) |
| OS | Linux 6.17.9-gentoo x64 |
| Node | v22.19.0 (V8 12.4.254.21-node.29) |
| Load average at start (1/5/15 min) | 8.47 / 10.36 / 9.15 |
| Load average at end | 6.78 / 9.43 / 9.24 |
| Wall time | 357 s |

Every measured scenario is run twice on the same input: as the engine evaluates by default (per-key indexes and a policy index: "indexed"), and, under the id suffix `@rescan`, with `incremental: false` (for Postgres `cache: false`), the evaluator from before incremental evaluation, which walks the window and considers every policy. The rescanning runs have their step budget lifted so that they finish; under the default budget they are denied on large keys (`probe-step-budget`). Every scenario that holds more than the default retention limits (100,000 events or 64 MiB on a key; 1,000,000 events or 1 GiB in the in-memory store) lifts them.

Latency is per `Engine.process` call on a decision request, in milliseconds, measured inside the scenario's own process. "First decision" is the first decision an engine makes on a key, where its index is built; it is not in the percentiles. "Across rounds" is the lowest and highest per-round figure; each round rebuilds the engine and replays the same input. "Append events/s" is history-only events through `process` while loading history (in the live-stream group it is every event of the mixed stream, requests included). "Heap B/event" is `heapUsed` growth after a forced GC per retained event, and "Policy set heap" is the same for `new Engine` alone. In the worker-thread group, decisions/s is all workers' decisions over the wall-clock time from the start signal to the last worker finishing, and the "rounds" are the workers. "Allow / forbid / no permit / error" counts the measured decisions by outcome: allowed, denied because a `forbid` held, denied because no `permit` held, and denied with an error (a refused request or a failed evaluation).

**Not run in this mode:**

- every scenario whose id does not contain one of: probe-rescan-read, probe-load-actions, probe-aggregate-rules (--only was given; 135 scenarios left out)

## 6. Worst cases

### probe-rescan-read: What the rescanning evaluator pays for each stored event

Status: **ok** (155.0 s)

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

**Control, no engine code: reading `ts` from every object of an array, built as a plain object and as `{ __proto__: null, ... }` with the same nine fields**

| objects | plain: ns per object (min of 7 passes) | no prototype: ns per object | no prototype / plain |
| --- | --- | --- | --- |
| 100,000 | 1.400 | 29.90 | 22.0x |
| 1,000,000 | 10 | 29 | 2.9x |

- at 100,000 events a decision with one `formerly within 1m` rule takes 8.043 ms by the rescanning evaluator against 0.04 ms with no temporal rule: 80 ns for each stored event, where the control reads a field of a prototype-less object in 29.9 ns and of a plain one in 1.4 ns

### probe-load-actions: Policy load time against the number of actions

Status: **ok** (90.8 s)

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

- with 10,000 rules, load time grows like (number of actions)^1.09 over the largest three action counts
- ten rules load in 2.5 ms under a schema of one action and in 54.6 ms under one that declares 1,000: the schema's actions cost time on their own

### probe-aggregate-rules: The aggregation rules one at a time, against the size of the key

Status: **ok** (109.1 s)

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

- a window of 1m holds 60 events, of 1h 3,600 and of 1d 86,400 once the key is that long; before that it holds the whole key

