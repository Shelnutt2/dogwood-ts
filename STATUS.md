# Status

Version 0.1.0, not yet published to npm. The language, both history stores,
information providers and the release workflow are implemented.

Everything here can be rerun with the command beside it, against Dogwood at
commit `51a1647ba86f7d6235d7ec6a8dc417de015abbb6`. [docs/testing.md](docs/testing.md)
says how to set that up and what each check does.

## Conformance

`DOGWOOD_REPO=../dogwood npm run conformance`

| Corpus | Cases | Result |
|---|---:|---|
| Temporal | 589 | 579 pass, 10 match without validation |
| Macros | 155 | 155 pass |
| Cedar and temporal mixed | 28 | 24 pass, 4 match without validation |
| Information providers | 94 | 90 pass, 4 match without validation |
| Documentation examples | 59 | 59 pass |
| Policy sets that must be rejected | 262 | 262 rejected |
| Cedar's requests | 59,736 | 59,736 agree on the decision and the determining policies |
| Cedar's policy sets, accepted or refused | 7,467 | 7,467 agree |

**No verdict is wrong.** The 18 cases marked "match without validation" are
policy sets that the validators of both implementations refuse. The reference's
test harness replays them anyway; so does ours, by a path the package does not
have, and every verdict matches. `test/reference-validator-rejections.json`
names them.

## Comparison with the reference

| What is compared | Command | Result |
|---|---|---|
| Every decision of generated policies, schemas and traces | `npm run differential -- --seed 1 --cases 5000 --mode gen` | 51,037 decisions, 0 disagreements |
| Every decision of mutated corpus cases | `npm run differential -- --seed 1 --cases 2000 --mode mutate` | 4,150 decisions, 0 disagreements |
| What loads: corpora and hand-written cases | `node test/validator-parity.ts` | 12,890 policy sets, 0 disagreements |
| What loads: generated policy sets | `node test/validator-gen/run.ts --seed 1 --cases 3000` | 0 disagreements |
| Failing closed, time and trace reading | `node test/reference-differential.ts` | 377 of 434 cases match, 57 differ by design |
| Provider calls | `node test/provider-differential.ts` | 10 of 10 match |

Differences by design are not counted as disagreements; README.md
[lists them](README.md#deliberate-differences-from-the-reference). In the first
two rows the only one that arises is a decision denied as `unordered-history`
(15 cases).

The Postgres store gives the same outcome as the in-memory store on every corpus
event (`node test/postgres/conformance-pg.ts`), and the indexed evaluator the
same verdicts as the one that rescans history
(`node test/incremental/equivalence.ts --corpora`).

## Performance

One shared desktop machine; [docs/performance.md](docs/performance.md) has the
method, the targets and the rest of the figures.

| Case | p50 | p99 |
|---|---:|---:|
| In memory, 1,000,000 events on the key, typical rules | 0.078 ms | 0.242 ms |
| The same, rules that aggregate heavily | 1.62 ms | 7.67 ms |
| 10,000 rules, 10 in scope of the request | 0.141 ms | 0.428 ms |
| Postgres on the same machine, 64 keys, 4 calls in flight | 1.276 ms | 7.040 ms |

## Known limitations

- One refused history event denies its partition key until the gap ages out or
  is acknowledged, and enough of them, on many keys, deny everyone
  ([docs/stores.md](docs/stores.md#what-refused-events-can-cost)).
- A gap that the Postgres engine could not write is unknown to other engines
  until it is written ([docs/stores.md](docs/stores.md#a-gap-that-cannot-be-written)).
- A count of distinct values, or a sum over them, costs what its window holds
  ([docs/performance.md](docs/performance.md#known-slow-cases)).
- A trace line of the maximum length takes about ten seconds to read.

[docs/security-review.md](docs/security-review.md#residual-risks) has the
residual risks in full.

## Not tested

- The release workflow, and npm's side of it: no version has been released.
- A real database failover, a network partition, a standby or a connection
  pooler, and PostgreSQL versions other than 16.
- Postgres performance with durable commits or over a network.
- Anything in production.
