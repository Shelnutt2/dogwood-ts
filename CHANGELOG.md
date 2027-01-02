# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0.0 a
minor release may contain breaking changes; each one is listed under
**Changed** or **Removed**.

A change in what the engine decides (any request that is allowed where it was
denied before, or the reverse) is always called out under **Security** or
**Changed**, never folded into another entry.

## [Unreleased]

Nothing has been published to npm yet.

### Added

- The engine prototype: parser, macro expansion, validator, Cedar evaluator,
  temporal evaluator and the in-memory `Engine`.
- A package build: compiled ESM and type declarations in `dist/`, an `exports`
  map, a `files` allowlist, and a stated Node range (`>=22`).
- `npm run pack:check`, which inspects the tarball, installs it into an empty
  project without lifecycle scripts, runs it and type-checks a consumer
  against the shipped declarations.
- Continuous integration on every supported Node line, with conformance
  against the Dogwood reference at a pinned commit.
- A release workflow that only stages on npm, through npm trusted publishing
  (OIDC) with provenance, from a protected tag, after approval on GitHub. A
  version becomes public when the owner approves the staged version on
  npmjs.com with a second factor. Two jobs build the tarball independently,
  on different Node and npm versions, and nothing is staged unless they agree
  byte for byte.
- `npm run lint:workflows`, which enforces the workflow security invariants
  as allowlists (the release workflow must match a committed description of
  itself exactly) and checks where `package-lock.json` takes each package
  from, alongside zizmor, actionlint, CodeQL, OpenSSF Scorecard and dependency
  review.
- Release hardening after a second independent review: the release workflow
  has a code owner, whose review GitHub requires of pull requests by other
  authors (not of the owner's own: `docs/repo-settings.md`); every
  action must be the commit recorded for it in the checker; the Node binary
  and npm are compared by content with committed digests in every pinned job;
  the `publish` job checks again, when it stages, that it is the first
  attempt, that the tag is still the tip of `main` and that the registry has
  nothing newer; and no linter configuration or suppression comment is
  accepted anywhere in the repository. `npm run check:agent-credential` says
  whether agent sessions hold the owner's GitHub credential, and
  `npm run check:release-path` prints the history of the three files that
  decide what the publishing job runs.
- A reproducible tarball: `npm run repro:check` builds it in two clean clones
  and compares, and CI does the same in two jobs on every pull request.
- `scripts/verify-published.mjs`, which checks a published version's bytes
  and what its provenance names, and `npm run check:settings`, which compares
  the live GitHub settings with `docs/repo-settings.md`.
- `SECURITY.md`, `CONTRIBUTING.md`, `docs/repo-settings.md` and
  `docs/releasing.md`.
- A history store interface (`HistoryStore`, `Options.store`) and
  `MemoryStore`, the default. History is indexed by partition key, so a
  decision reads only its own key's events, and `max_horizon` eviction costs
  what it evicts.
- `dogwood-ts/postgres`: `PostgresEngine`, with history in PostgreSQL 14 or
  later. One transaction per event; decisions on one partition key serialized
  across processes; events stamped by the database; retention by
  `max_horizon` with `prune()`; a versioned, idempotent `migrate()`; a store
  bound to its event schema by a fingerprint. An allow is returned only after
  a confirmed commit. `pg` is an optional peer dependency and is never
  imported: the caller supplies the pool. See `docs/stores.md`.
- Information providers through the Postgres engine: asked inside the
  transaction, under the partition key's lock, each within its time budget.
- `PostgresEngine.process(event, { idempotencyKey })`: a retry with the same
  key returns what the first call committed and records nothing.
- `npm run test:postgres` (which includes the reference differential's
  fail-closed cases through the Postgres store), `test/postgres/conformance-pg.ts`
  (every reference corpus through the Postgres store),
  `scripts/pg-test-cluster.sh`, and a `postgres` CI job that runs them on the
  runner's own PostgreSQL.
- Incremental evaluation of temporal conditions (`docs/incremental.md`):
  conditions are compiled at load into plans that read per-partition-key
  indexes, maintained by the store on append and eviction, instead of
  rescanning the key's window. The rescanning evaluator remains as the
  fallback and as the oracle the incremental one is tested against; no verdict
  changes. `Options.incremental: false` turns it off.
- `engine.plan()` and `PostgresEngine.plan()`: a machine-readable report of
  how each temporal condition is evaluated (indexed, enumerating, partly
  indexed or rescanned, and why), the indexes kept per key, and how policies
  are filed. `enumerating` (and `summary.enumerating`, and the operator
  access `enumerate`) is a count of distinct values or a sum over them: an
  index drives it, and it reads every matching event of its window on every
  decision. Such conditions were reported as `indexed` before; 189 of the
  986 in the reference corpora are.
  The types `PlanReport`, `ConditionPlan`, `OperatorPlan` and `IndexSpec` are
  exported, and so are `HistoryIndex` and `HistoryIndexer`, which a custom
  `HistoryStore` sees in `RecordRequest.indexer` and returns in
  `HistoryWindow.index` if it keeps an index (it need not).
- A policy index: a decision considers only the policies whose scope can
  match the request's action, principal and resource. `Decision.rules` and
  errors are unchanged.
- A window cache in the Postgres store (on by default, `cache: false` to turn
  it off): each process keeps the decoded events and indexes of recently used
  keys and validates them inside every transaction, under the key lock,
  against a per-key generation and a store epoch that every writer maintains.
  It is bounded over all keys (`cache.maxEvents`, 200,000; `cache.maxBytes`,
  128 MiB of stored events; `cache.maxKeys`, 5,000), least recently used
  dropped first, and the key used last always stays: no key within
  `historyLimit` and `maxWindowBytes` is too large to cache. It holds events
  only; a key's gap, clock and limits are read from the database by every
  call. `store.cacheStats()` and `engine.invalidateCaches()`.
- A decision that ran out of steps is an `EngineLimitError` with the code
  `'step-budget'`, like every other limit: `Decision.code` says so, and
  `onPolicyError: 'skip'` never skips it.
- `test/incremental/`: a differential harness that decides every corpus trace
  and generated policy sets and traces incrementally and by rescanning, side
  by side; a measurement script; and assert mode, under which every decision
  is reached both ways and a difference is a deny
  (`node --import ./test/assert-incremental.ts ...`; a switch for this
  repository's tests, absent from the package).
- Work on a value whose size an event chose is done once a decision or charged
  to the step budget by that size. An entity's uid was built again at every
  attribute read, `has`, tag read and `in`, and a provider call's arguments
  were read through each time evaluation reached it, for a step each: with an
  id of 300,000 characters, 20,000 policies that read the principal took 23
  seconds (security review G-41) and take 0.04. Keys made of long texts
  (members of large sets, rows of an aggregate) are charged a step for every
  64 characters, where it was 256, so a decision that makes many of them runs
  out of steps sooner. A provider's failure, and the text an extension
  constructor refuses, are cut where they are very long (2,000 and 200
  characters). No other verdict or message changes.
- `ProviderOptions.version`: a string of the caller's that goes into the hash
  an idempotent replay is bound to, for a change in a provider's code or data
  (docs/providers.md, "Versions and replays").
- `npm run pack:check` now also proves that no shipped file imports a package,
  that `dogwood-ts/postgres` loads and works without `pg` installed, that
  nothing but the two entry points can be imported, and that validation cannot
  be skipped through the Postgres entry point either.
- A benchmark suite under `bench/` (not part of the package): deterministic
  workloads; decision latency, throughput and memory against history size,
  rule count, key count and worker threads; live streams under `max_horizon`;
  the Postgres store with one caller and with concurrent writers from several
  processes; policy load time; worst-case probes; and a comparison with the
  reference CLI and wasm build. Every scenario runs by the default evaluator
  and by the rescanning one (`incremental: false`, `cache: false`), side by
  side. `npm run bench`, `npm run bench:quick`, and `node bench/compare.ts`
  for a before/after table of two runs. Results, open worst cases and the
  proposed targets against what was measured are in `docs/performance.md`.
- `npm run bench:ci` and a `bench` CI job: the quick suite followed by a
  scaling-shape check (`node bench/compare.ts --shape`), which compares ratios
  measured inside one run with a committed baseline and has no threshold in
  milliseconds. `test/incremental/measure.ts` is folded into the suite.

- History gaps. `Options.onHistoryGap: 'deny' | 'report'` (default `'deny'`),
  `Outcome.gap` and `Outcome.gapError`, `engine.gaps()`, `engine.gap(key)`,
  `engine.acknowledgeGap(key)` and `engine.keyOf(event)` on both engines
  (asynchronous on `PostgresEngine`), the `HistoryGap` type, and optional
  `openGap`, `acknowledgeGap`, `gaps`, `gap` and `prune` on `HistoryStore`.
- `Options.onRefused(event, reason, outcome)`: called for every event that
  did not enter history.
- Limits, each with a default: `Options.maxEventBytes` (4 MiB),
  `Options.maxWindowBytes` (64 MiB), `Options.maxPendingPerKey` (1,000),
  `Options.maxPending` (10,000), `new MemoryStore({ maxEvents, maxBytes })`
  (1,000,000 events, 512 MiB), and the reference's bounds on one event
  (100,000 values, 16 Mi string characters, 128 levels of nesting). Sizes are
  an upper estimate of the heap an event holds (`estimateBytes`), the same in
  both stores. Exported: `DEFAULT_HISTORY_LIMIT`, `DEFAULT_MAX_EVENT_BYTES`,
  `DEFAULT_MAX_WINDOW_BYTES`, `DEFAULT_MAX_BYTES`, `DEFAULT_MAX_EVENTS`,
  `estimateBytes`.
- The store-wide gap: `STORE_WIDE` (`'*'`), `HistoryGap.storeWide`, and
  `acknowledgeGap('*')` on both engines; `MAX_GAP_CAUSE_LENGTH` (200);
  `engine.acknowledgeGaps(filter?)` on both engines and, optionally, on
  `HistoryStore`, with the `GapFilter` type: every gap, those with a given
  cause, or those of a list, in one call; `acknowledgeGap(key, seen)`;
  `Outcome.storeWideGap`, `Outcome.lostKey` and `Outcome.storeFull`;
  `PruneResult.gaps` and `PruneResult.gapOnlyKeys`;
  `MemoryStore.keysHeld`; optional `HistoryIndex.bytes`.
- `MAX_KEY_LENGTH` (4,096): the longest partition key, in characters of its
  text. `Options.maxPendingBytes` (256 MiB, `DEFAULT_MAX_PENDING_BYTES`) and
  optional `HistoryWindow.sizes`.
- `MAX_TRACE_LINE_LENGTH` (16 Mi characters): the longest line
  `parseTrace` and `parseTraceLine` read.
- Postgres: `PostgresOptions.gapLockTimeoutMs` (default ten times
  `lockTimeoutMs`) and `maxPendingGaps` (default 10,000);
  `engine.pendingGaps()` and `engine.close()`; `Outcome.gapError.pending`
  (and `Outcome.gapError.held`, for a store without `openGap`);
  the `PendingGap` type, `GapNotRecordedError` and
  `DEFAULT_MAX_PENDING_GAPS`; a `size` column on the events table.
- `engine.prune(now, { dropEmptyKeys? })` for the in-memory store.
- `Decision.code`: a machine-readable reason when the engine itself denied:
  `'step-budget'`, `'hierarchy-budget'`, `'history-gap'`, `'queue-full'`,
  `'stale-replay'`. `EngineLimitError` and `CedarEvaluationError` are
  exported.
- Postgres: `PostgresOptions.maxReplayAgeSeconds` (default 300),
  `clockSkewToleranceSeconds` (default 60) and `onClockSkew`;
  `PostgresOutcome.clockAheadSeconds`; `DEFAULT_MAX_REPLAY_AGE_SECONDS`.
- `test/hardening.test.ts`, `test/postgres/hardening.pgtest.ts` and
  `node test/security/replay-findings.ts`: a regression test and a replayed
  reproducer for each engine, store and package finding of the security
  review.
- A validator audit, `docs/validator-audit.md`: every diagnostic the
  reference can raise while loading a policy set (688 rows), each with a
  case the reference refuses and its nearest neighbour the reference accepts
  (3,952 cases, `test/validator-cases/`). The reference's verdict on each is
  recorded (`test/fixtures/validator-reference.json`) and compared on every
  `npm test`.
- `test/validator-gen/`: a seeded generator of valid and near-valid policy
  sets and its accept/reject differential against the reference validator;
  one run of 3,000 cases is recorded and compared on every `npm test`.
- `test/differential/` and `npm run differential`: generated schemas, policy
  sets and traces, and mutants of every reference corpus case, replayed
  through the reference CLI and through this engine, with every verdict,
  every determining policy and every refused event compared, under the
  reference's behaviour and again under this engine's defaults. Disagreements
  are minimized to a reproducer. The reference's answers for 1,000 generated
  cases are recorded (`test/fixtures/differential-reference.json`) and
  compared on every `npm test` and in CI. `docs/testing.md`.
- `test/fuzz/` and `npm run fuzz`: a fuzzer for the policy, schema, event
  schema and trace readers and everything downstream of them, looking for
  crashes, hangs and super-linear time, with its findings kept as fixtures
  that every `npm test` replays. `test/property/`: properties of the engine
  checked on generated cases.
- Nesting limits at the reference's numbers (`src/limits.ts`): 32 levels in
  policy text, temporal blocks, expression trees (before and after macro
  expansion) and event schemas, 64 in a Cedar schema. Input nested 100,000
  deep of any kind is a `DogwoodError`.

### Security

Fixes for the engine, store and package findings of the independent security
review (`docs/security-review.md`). Each changes what is decided for some
input; none changes a verdict of the reference corpora under the reference's
own behaviour (`onHistoryGap: 'report'`).

- **A gap the engine holds itself does not clear too early** (G-48; a wrong
  allow). For a store that has no `openGap`, or whose `openGap` threw, the gap
  was dated by the next event on the key even when that was stamped before the
  lost one, and could clear while the lost event was still inside a window. It
  is now dated as `MemoryStore` dates it.
- `acknowledgeGaps({ cause: '' })` is refused: it cleared every gap.
- **An event schema with many partition pins loads in linear time.** Every
  pin was compared with every other: 32,768 pins took 16 seconds to load with
  a temporal rule, and take under one.
- **Every refused event that may have been a fact leaves its gap** (G-46; a
  wrong allow). With partition pins, a history event whose top level could not
  be read (no `ns`, a resource that is not a plain uid, an accessor, an id
  over 16 Mi characters), or of an undeclared kind or action, was reported and
  left no gap, so a `forbid` that needed it did not fire. Now only what names
  the key has to be readable. An event of an unknown or unreadable kind leaves
  a gap too, and one whose kind is known to be a decision kind never does,
  also with no pins when it cannot be read.
- **A gap does not hold on to the text it was cut from** (G-47). A reason cut
  to 200 characters was a view of the whole refused text, which stayed in
  memory uncounted: 100 gaps held 380 MiB. Causes are copied, and messages
  quote at most 64 characters of a caller's text.
- **Acknowledging says what was seen** (G-39). `acknowledgeGap(key, gap)` and
  `acknowledgeGaps({ seen })` leave a gap alone when another event has been
  lost on its key since.
- **One refused event costs at most its own key** (G-40). A refused response
  whose principal id was very long filled the room for gaps by itself, and the
  store-wide gap then denied every key on every engine of a Postgres store. A
  partition key is now at most 4,096 characters, an event past that is
  refused (a request: denied), and gaps are bounded by the number of keys
  alone. Requests from principals with longer ids, which were decided before,
  are now denied (README, "Deliberate differences").
- **Recovering from many gaps is one call, and the state is loud** (G-42).
  `acknowledgeGaps()` clears them all, also in a store so full of gaps that
  it refused everything, which used to take one call a key or a restart. The
  first outcome that is, or is denied by, a store-wide gap carries
  `storeWideGap`, and one refused by a full store `storeFull`. A lost event
  stamped in the far future no longer dates its gap there: a gap is dated at
  most `max_horizon` past the clock that dates it. And a gap whose date was
  taken away by a later loss is not dated earlier than it was.
- **A gap kept store-wide for want of room is not let go for another's sake.**
  In the Postgres engine, when a loss that was pending under `*` was filed
  under its own key after all, it could take a later loss off the pending list
  with it, if the list had been written or cleared in between.
- **An array is as long as it says once** (G-43). A proxy array whose `length`
  was an object got that object, the caller's own, into the stored event. A
  length that is not one refuses the event.
- **What waiting decisions hold is bounded** (G-44). Events that
  `processAsync` decisions wait on were in no limit once the store had let
  them expire. `maxPendingBytes` bounds them; a request past it is recorded
  and denied (`code: 'queue-full'`).
- **The trace reader is linear in the length of a line** (G-26). A run of
  white space (and a run of backslashes inside a string) made
  `parseTraceLine` quadratic: 20,000 spaces took seconds. Every scan is now a
  single pass, a line longer than 16 Mi characters is refused before it is
  read, and `test/trace-linearity.test.ts` times 550 hostile shapes at two
  sizes. What a line reads as is unchanged.
- **A gap that cannot be written is not lost** (G-27). With the Postgres
  engine, a history event refused while its key was busy or the pool was
  exhausted could leave no gap, and the next request on the key was allowed.
  The engine that lost the event now keeps the gap, denies the key
  (`code: 'history-gap'`), writes the gap first in its next transaction on
  the key and from a background retry, and waits longer for the key's lock
  to write a gap than to decide. Requests that were allowed in that
  situation are now denied. Another engine on the store still does not know
  of a gap until it is written (docs/stores.md, "A gap that cannot be
  written").
- **Sizes are what the heap holds** (G-28, G-31). The limits counted an event
  at 2 to 14.8 times less than it cost in memory, so a store within its
  default limits could exhaust a 1 GiB heap and abort, losing the in-memory
  history; and the Postgres store counted encoded text, so the two stores
  refused different events. Both now count the same upper estimate of heap,
  computed once and stored with the event. Events that were accepted are now
  refused when they are over a limit by that count: with the defaults, an
  event of more than about 4 MiB of heap (was: 1 MiB of text, which could be
  7 MiB of heap).
- **Gaps are inside the limits and are dated safely** (G-32). A key that held
  only a gap was counted nowhere and never pruned; a gap for an event stamped
  behind an idle key's clock was dated at that clock and could be over before
  the lost fact had left the window; and with no partition pins a malformed
  history event opened no gap although all history is one key. Gaps are now
  counted and pruned, a gap with no trustworthy time is dated by the next
  event on the key, a gap there is no room to file becomes the store-wide gap
  instead of being dropped, and with no pins every refused event that is not
  a request opens the gap. Requests that were allowed in those three
  situations are now denied.
- **A store that tracks no gaps no longer fails open.** Over a caller's
  store with no `openGap` (or one whose `openGap` threw), a refused history
  event was reported with `gapError` and the next decision on its key was
  allowed, under `onHistoryGap: 'deny'`. The engine now keeps such a gap
  itself and denies on its account (`gapError.held`; `engine.gaps()`,
  `engine.gap(key)`, `engine.acknowledgeGap(key)` and `engine.prune(now)`
  include it). It is that engine's alone and does not outlive the process:
  docs/stores.md has the store author's contract. `engine.acknowledgeGap`
  no longer throws over such a store. `onHistoryGap: 'report'` is unchanged.
- **`MemoryStore.events()` returns copies** (G-34), and so does `plan()`.
  Changing a returned event used to change history, and differently for the
  indexed and the rescanning evaluator.
- **A stored event is an object with a fixed layout that inherits nothing.**
  It was an object with no prototype, which V8 keeps as a hash table: reading
  a field of one cost several times what it costs on an ordinary object, and
  a rescanning decision reads three for every event in the window. Now the
  engine's copy and what the Postgres store decodes are instances of one
  class whose prototype object is empty, frozen and has no prototype itself,
  so a field an event lacks (`principal`, `resource`, an entity's `tags`) is
  still undefined whatever `Object.prototype` holds.
  `Object.getPrototypeOf(event)` is therefore no longer `null`. Measured on
  one machine: three field reads of each of 100,000 stored events, 84 to 89 ns
  an event before and 17 to 20 ns after; a ten-rule decision that rescans a
  key of 100,000 events (`incremental: false`), 214 ms before and 149 ms
  after, and 113 ms before and 19.5 ms after when every event is turned away
  at its action; by `bench/rescan-ab.ts`, the typical ten-rule set over
  one-minute windows on such a key, 9.0 ms before and 1.0 ms after
  (docs/performance.md, finding 2). An event also takes about 350 bytes less
  heap.

- **A refused history-only event now locks its partition key** (G-04). Before,
  it was only `recorded: false` in a return value, and later decisions were
  made over history that lacked it: a `forbid` that depended on the lost event
  did not fire. By default every decision on that key is now denied
  (`code: 'history-gap'`) until the key's clock passes the gap by
  `max_horizon` or `acknowledgeGap` is called. Requests that were allowed
  after a refused history event are now denied; three reference corpus cases
  are among them (README, "Deliberate differences"). `onHistoryGap: 'report'`
  restores the previous behaviour.
- **Time is per partition key** (G-04). One key stamped ahead no longer makes
  other keys' events "go backwards": events that were refused for another
  key's clock are now recorded, and the decisions that depend on them change
  accordingly.
- **`onPolicyError: 'skip'` skips only Cedar evaluation errors** (G-03). An
  exhausted step budget, a hierarchy too large to walk, an internal error and
  three kinds of provider failure under `evaluation: 'reached'` used to be
  skipped along with the `forbid` they stopped, and the request allowed. They
  now deny. The walk of an entity hierarchy is iterative and bounded
  (1,000,000 steps) and no longer overflows the stack.
- **The event is read once** (G-02, G-11). Both engines copy the caller's
  event at the call and use only the copy. `PostgresEngine.process` used to
  check the object at the call and store and decide whatever it held later;
  the in-memory engine read `ts` more than once, and an accessor could make
  it evict all history. Accessors, non-plain objects and non-integer
  timestamps are refused.
- **Values are checked by payload** (G-10). `{ k: 'long', v: 5 }`, a numeric
  entity id and similar are refused with a reason. They used to pass the
  conformance check and then compare unequal to everything, so a `forbid`
  comparing against them did not fire. `long()` throws unless given a bigint
  in the 64-bit range.
- **Idempotent replays are bound to the policies and to an age** (G-06). A
  stored allow is returned again only under the same policies, schemas and
  verdict-changing options, within `maxReplayAgeSeconds`, and on a key with
  no open gap; otherwise the replay is a deny (`code: 'stale-replay'`).
  Before, it was returned for as long as the event was kept, after any
  policy change.
- **One principal can no longer fill the in-memory store for everyone**
  (G-07). `historyLimit` is per partition key in both stores, and the
  in-memory store has separate caps over all keys.
- **Events and windows are bounded in bytes** (G-08), in both stores; in
  Postgres the window query stops at the bound in the database.
- **`processAsync` bounds its queue** and waiting decisions share one window
  (G-12).
- **Macro expansion is bounded before the work is done** (G-13), by the
  reference's budget of 1,000,000 nodes, charged as the reference charges it:
  a policy set the reference refuses for size is refused here, at once.
- **Options are own properties, read once** (G-14). Nothing on
  `Object.prototype` is taken for an option, a test switch, an idempotency
  key or a field of an event.
- **The published package has no test-only switches** (G-15). The modules
  that let this repository's tests skip validation and replace the Postgres
  store's clock, hash and lock are replaced in `dist/` by inert stubs;
  `npm run pack:check` proves it from the installed tarball by importing
  every shipped file by path.
- **Postgres: the store's binding is read with the key lock held** (G-16). A
  call that waited for its key while the store was re-bound to another
  definition is now refused; it used to write, and delete, under the old one.
- **Postgres: a key stamped ahead of the database clock is reported** (G-17):
  `clockAheadSeconds` on every outcome and `onClockSkew` past a tolerance.
  The clamp is unchanged.
- `process` and `processAsync` no longer throw on something that is not an
  event, and `PostgresEngine.process` no longer rejects when a failure throws
  a value that cannot be converted to text (G-24). A confirmed COMMIT stays
  confirmed if the pool throws when the connection is given back (G-25).
- **A `//` comment ends at a carriage return, as in the reference.** It
  ended only at a line feed, so a policy written after a comment on a line
  ended by a bare carriage return was not read: a `forbid` there was dropped
  and the request it forbids was allowed. Found by the validator audit.

Fixes for the budget and evaluator findings of the review's second pass.

- **No read in the engine is answered by a prototype** (G-30). The engine
  read its own objects through the prototype chain where a member was
  optional: with `Object.prototype.target` set, a scope with no constraint
  took it for one, and a request two `forbid`s deny was allowed; `indexAt`
  and `sum` did the same to the incremental evaluator and the Postgres window
  cache. Every object the engine builds now has every member of its type,
  everything a caller hands in is read as an own property, and a name that
  comes from a policy, a schema or a trace (`constructor`, `toString`) is
  looked up as a name like any other. A static check of every property read
  in `src/` and a test that sets every property name the source mentions on
  `Object.prototype` and `Array.prototype` run in `npm test`.
- **`in` and `like` cost what they are charged** (G-29). What an entity is a
  descendant of is worked out once per decision, a step an edge, and every
  `in` after that is a lookup; before, each policy walked the hierarchy again
  for two steps, and 20,000 policies against a principal with 15,000 parents
  ran for 35 seconds under the default budget. `like` is matched in one pass
  over the text and charged a step for every 32 characters a search reads;
  before, it took pattern times text turns at a step for 256. Also charged
  now: putting the keys of nested sets in order, and a policy that ends in
  an error (32 steps), and a row a predicate yields where rows are collected
  (4 steps: a count of distinct values took a step for 1.5 microseconds, a
  rescanned `count_within` over a day a step for 1.1). The worst decisions
  measured under the default options take 0.13 to 0.14 seconds at the
  median and 0.17 for the slowest single one, 0.16 to 0.17 and 0.21 with
  `incremental: false` (`docs/incremental.md`, "Choosing the default";
  `probe-budget-worst` in the benchmark suite measures them).
  Verdicts change only for decisions that now run out of steps where they
  ran long before: more than about 15,000 policies that each end in an error
  on one request; `like` searches that read more than about 16 million
  characters in one decision; an aggregate that is not read off the index
  over more than about 100,000 matching events in its window; and, with
  `incremental: false`, aggregates over long windows: a `sum_within` over a
  day runs out at about 91,000 events on the key, a `count_within` over a
  day at about 62,000, four typical rules together at about 66,000 (was
  89,600).
- **A limit ends the decision where it is met.** After a policy ran out of
  steps (or met any other engine limit) every later policy was still
  considered and failed the same way, which took time the budget did not
  bound. `Decision.errors` now names the one policy that met the limit
  rather than that policy and every one after it; the verdict (a deny,
  `rules: []`, the limit's `code`) is the same.
- **`maxReplayAgeSeconds` must be a positive, finite number** (G-39).
  `Infinity` was accepted and made a stored allow replayable at any age; `0`
  and negative numbers, which refused every replay, are now refused at
  construction along with it.
- **An idempotent replay is bound to the providers too** (G-39): the hash
  stored with a decision covers the names of the providers implemented, the
  `evaluation` mode and `providers.version`. A replay of an allow decided
  under other providers is a deny with `code: 'stale-replay'`. An allow
  recorded by an earlier development build replays as that deny once.
- **The core reads no environment variable** (G-39). `DOGWOOD_ASSERT_INCREMENTAL`
  was read when the engine was imported and made every decision run twice;
  it does nothing now.

### Changed

- `maxEventBytes` defaults to 4 MiB and `MemoryStore`'s `maxBytes` to
  512 MiB, both in the new unit (an upper estimate of heap); they were 1 MiB
  and 1 GiB in a unit that undercounted. The refusal for an oversize event
  reads `(about N bytes; the limit is M)` in both stores.
- A gap's reason is cut to 200 characters in both stores (Postgres: was 500).
- A gap's `at` can be absent in the in-memory store (not yet dated), and a
  gap opened for an event stamped behind its key's clock is dated by the next
  event on the key, not by the key's clock.
- The Postgres store's description of itself names its table layout, so a
  store created by an earlier development build (no `size` column) is refused
  on first use and by `migrate()`. Nothing was released with the old layout.
- `PostgresEngine.gap(key)` answers with the store-wide gap when the key has
  none of its own.

- **A policy set loads exactly when the reference loads it**, on every case
  of the validator audit but the 33 it lists (`by design`). 171 of its rows
  changed. Sets that loaded and are now
  refused: macro definitions with a fault, called or not (reserved names,
  one name in both dialects, macro-in-macro, undeclared parameters); event
  schemas the reference's derivation refuses; trailing commas, unparenthesized
  nested operators and arrays in temporal conditions; arguments and binders
  of a type the event schema's field does not hold; declared `providers`
  attributes; sets over the reference's node budgets. Sets that were refused
  and now load: scopes in any order or with variables left out, parenthesized
  scope operands, strings continued over a line, macros named `principal` or
  `context`, `Boolean` and unqualified entity types in an event schema, sets
  of more than 100,000 nodes within the reference's budget of 1,000,000.
- **An event is checked against the types the validator reads.** A field the
  event schema names has the type the reference reads its text as: `Boolean`
  is `Bool`; an entity type is looked up in the action's namespace, then as
  written; a name that is neither (a common type, `__cedar::String`) admits
  every value; a field written out under `input` or `output` that the
  action's context declares has the context's type and requiredness. Before,
  an event with a `Boolean` field or an unqualified entity type was refused
  as nonconforming, so its request was denied where the reference allows it;
  a field typed by a common type was refused, or checked against the common
  type, where the reference checks nothing.
- **A policy set nested deeper than the reference allows is refused**, as
  the reference refuses it: more than 32 brackets and `if`s open at once in
  policy text, more than 32 brackets and operand keywords in a temporal
  block, a condition, scope operand or macro body whose tree is deeper than
  32 before or after macro expansion, more than 32 brackets open in an event
  schema, more than 64 in a Cedar schema. These loaded before.
- **A window no condition uses is not checked**, as in the reference: a
  negative one (`def temporal unused() { formerly within -5s ... }`) or one
  longer than 2^53 - 1 seconds, in the body of a macro that nothing calls or
  in an argument the macro drops, loads. The parser refused both wherever
  they were written. A window a condition uses is refused as before (a
  negative one now with the reference's words), and so is an amount outside
  64 bits anywhere. Found by the differential tests.
- **An `input` or `output` that is not a record gives an event no field.**
  `...inputs(A)` spreads a record; where an action declares `input: Long`,
  the reference checks nothing an event logs under that name. Here such an
  event was refused as nonconforming (`field input has the wrong type`,
  `required field input is not logged`), so its request was denied and later
  decisions did not see it, where the reference allows. Found by the
  differential tests.
- **A policy set is refused when following its schema's hierarchies takes
  more than 1,000,000 steps** (`hierarchy-budget`). The members of an entity
  type or action group are now found when a scope first names the group,
  instead of for every group at load: a chain of 8,000 action groups took 31
  seconds to load and now takes a tenth of a second.
- `like` runs in time linear in the pattern and the input (it was their
  product, bounded by the step budget), so a long pattern against a long
  string is answered instead of denied for the budget. Type comparison and
  the printing of a type in a diagnostic are bounded for schemas whose common
  types fan out; a diagnostic prints at most 1,000 nodes of a type, then
  `<truncated>`, as Cedar does.
- **The trace reader reads what the reference reads** (G-09). `parseTrace`
  and `parseTraceLine` are a port of the reference's trace reader: of the 59
  spellings the review's probe holds, 29 were read differently before and 2 are now (timestamps
  beyond 2^53, refused by design). Some lines that were parse errors are now
  events, and the reverse. Text that is not a decimal or extension value
  Cedar accepts is kept, as in the reference: in a logged field the event is
  refused; in the request context or in entity data the request is recorded
  and denied.
- In the in-memory store, `max_horizon` eviction happens when a key is
  written. Keys that go quiet keep their last events until `engine.prune(now)`
  is called; run it on a timer.
- `MemoryStore.lastTimestamp` is the timestamp of the event recorded most
  recently, under any key; the order check is per key (`lastTimestampOf(key)`).
- Postgres schema version 1 gains `keys.bytes`, `keys.gap_at`,
  `keys.gap_count`, `keys.gap_cause`, an index on open gaps, and
  `events.policy`. Nothing has been released; a store created by an earlier
  development build must be recreated.
- `Engine.processAsync` appends its event before it returns, so history has
  the order of the calls whichever of `process` and `processAsync` made them.
  Decisions are reached one at a time per partition key instead of one at a
  time per engine: different keys no longer wait for each other. A `process`
  call made while `processAsync` decisions are outstanding is now recorded in
  call order (before, it was recorded ahead of calls still queued). No
  verdict changes for calls that were already made in order through
  `processAsync` alone.
- **The step budget bounds all of a decision's work, and its default is
  500,000 steps (was 5,000,000).** Before, only temporal condition nodes were
  counted: events skipped outside a window, members compared in set equality
  and `contains*`, Cedar expression nodes and hierarchy walks were free, so a
  decision could run for minutes without reaching the budget. Now every one
  of those is charged to one budget per decision, in both evaluators.
  Decisions that did more than 500,000 steps of work are denied where they
  were answered before; none in the reference corpora comes within a factor
  of 1,900 of that. Without an index a decision takes a few steps per event
  in its window: see `docs/incremental.md` before turning the index off on
  large keys.
- **Role-based policy sets are inside the default budget** (G-39): 5,000
  policies `permit (principal in Group::"...", ...)` and a principal in 100
  groups were denied with `step-budget`; they take 10,100 steps of the
  500,000 now, and 10,000 policies with 1,000 groups take 21,000.
- **The budget error reads `evaluation step budget exceeded`** (was
  `temporal evaluation budget exceeded`, also for decisions with no temporal
  condition). `Decision.code` is `'step-budget'` as before; branch on that.
- With `monotonicTime: false`, `previous` and `since` over a pinned history
  whose own timestamps go backwards are read by position, where the
  reference's `replay` reads them by time (G-33). Not changed; recorded from
  the reference in 180 cases, 40 of which differ, and listed in the README's
  deliberate differences. Nothing differs under the default options.
- Set `==`, `containsAll` and `containsAny` take time linear in the sizes of
  the sets (they were quadratic). Results are unchanged.
- A window whose timestamps are in order is bounded by binary search and a
  loop over it stops at the window's edge, instead of visiting every event
  the key holds.
- Postgres schema version 1 gains `keys.gen` and `meta.epoch` (what a cached
  window is checked against). As with the other columns added before any
  release, there is no upgrade path: a store created by an earlier
  development build must be recreated.
- "timestamp went backwards" is now checked by the store, after the event's
  fields. An event with a backwards timestamp and another fault is refused for
  the other fault; it is refused either way.

[Unreleased]: https://github.com/Shelnutt2/dogwood-ts/commits/main
