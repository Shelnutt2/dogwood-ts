# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0.0 a minor
release may contain breaking changes; each one is listed under **Changed** or
**Removed**.

A change in what the engine decides (any request that is allowed where it was
denied before, or the reverse) is always called out under **Security** or
**Changed**, never folded into another entry.

## [Unreleased]

Nothing has been published to npm yet. This section lists what 0.1.0, the first
release, contains.

### Added

**Language**

- The Dogwood policy language at the reference's commit `51a1647`: Cedar
  policies, temporal conditions over event history, `def cedar` and
  `def temporal` macros, Cedar schemas in Cedar syntax, and event schemas with
  pins, `max_window` and `max_horizon`.
- Validation on every load, with no way to turn it off. A policy set loads when
  the reference loads it, except for the differences listed in README.md. The
  reference's nesting limits and node budgets apply.
- `parseTrace` and `parseTraceLine`, which read the reference's trace format.

**Engine**

- `Engine`, which records each event and decides requests, synchronously
  (`process`) or with asynchronous information providers (`processAsync`).
- Fail closed: a policy error, a limit, a provider failure or a malformed event
  denies with a reason. When a limit caused it, `Decision.code` names the limit.
  `onPolicyError: 'skip'` gives Cedar's behavior for Cedar evaluation errors
  only.
- History gaps: when a history event is refused, decisions on its partition key
  are denied until the gap expires or is acknowledged (`gaps`, `gap`,
  `acknowledgeGap`, `acknowledgeGaps`, `onRefused`). `onHistoryGap: 'report'`
  gives the reference's behavior.
- Limits with defaults for history, event size, memory, waiting decisions and
  the work of one decision (`stepBudget`).
- Evaluation from indexes, so that the cost of most decisions does not grow with
  history. `engine.plan()` reports how each condition is evaluated, and
  `incremental: false` turns the indexes off.
- Information providers as TypeScript functions, declared in the reference's
  `providers.json`.

**History stores**

- `MemoryStore`, the default, in the memory of one process. The `HistoryStore`
  interface is for stores of your own.
- `PostgresEngine`, from `@shelnutt2/dogwood-ts/postgres`: history in PostgreSQL
  14 or later, shared by any number of processes, with one transaction per
  event, idempotency keys, retention by `max_horizon`, and a per-process cache
  of recent windows. `pg` is an optional peer dependency.

**Package**

- ES modules with type declarations for Node 22 and later. No runtime
  dependencies and no install scripts.
- Releases are built reproducibly and carry npm provenance. SECURITY.md says how
  to verify one.

### Security

- An independent review by AI agents covered the engine, the stores, the package
  and the release process. `docs/security-review.md` in the repository lists its
  findings, the ones that are not fully fixed, and the residual risks.

[Unreleased]: https://github.com/Shelnutt2/dogwood-ts/commits/main
