# Security review

An independent review of the engine, the history stores, the npm package and the
CI and release workflows. **The review was done by AI agents that wrote none of
the code under review and none of the fixes.** It is not an audit by a
professional security firm.

It produced 48 findings: none critical, 2 high, 14 medium, 26 low and 6
informational. Of these, 40 are fixed, 3 partly fixed, 2 not fixed, and 3 are
accepted as design choices with the residual risk stated. The reviewers have not
re-tested three of the fixes: G-33, G-36 and G-48.

To report a vulnerability, see [SECURITY.md](../SECURITY.md).

Contents: [scope and method](#scope-and-method) · [findings](#findings) ·
[residual risks](#residual-risks) ·
[what was attacked and held](#what-was-attacked-and-held) ·
[what was not tested](#what-was-not-tested)

## Scope and method

| Commit | What was reviewed there |
|---|---|
| `75e8ec8` | The engine, the stores, the package, the workflows: G-01 to G-25 |
| `352b268` | The same findings again, the fixes, and incremental evaluation: G-26 to G-39 |
| `1206a1b` | All 39 findings again, and the fixes: G-40 to G-47 |
| `6e59729` | G-39 to G-47 again, and the fixes: G-48 |

The live settings of the GitHub repository were read as well. The review took
place on 2027-01-01 and 2027-01-02.

- **Reading.** The evaluators, the stores, the event boundary, the trace reader,
  the Postgres store and codec, every workflow and every release script.
- **Running.** Engine, store and package findings were reproduced with a script.
  Where a verdict is said to differ from the reference, both were run: the
  reference is the `dogwood` CLI built from commit `51a1647`. Some CI and
  release findings are from reading only, because the release workflow has never
  run.
- **Re-testing.** Fixes were run against the reviewers' original reproducer and
  then attacked.
- **Differentials.** Generated policies and traces were decided by the
  incremental evaluator, the rescanning evaluator, the reference and the
  Postgres store, and the verdicts compared.
- **Environment.** Node 22.19.0 on Linux, PostgreSQL 16.13, `pg` 8.23.1. Node 24
  and 26 ran the packaging checks only.

To replay the engine, store and package findings:

    npm run build
    DOGWOOD_PG_URL=<a test database> node test/security/replay-findings.ts

It prints one line per finding. The regression tests carry the finding's id in
their name: `test/hardening.test.ts`, `test/budget.test.ts`,
`test/long-values.test.ts`, `test/postgres/hardening.pgtest.ts` and
`test/postgres/security-round2.pgtest.ts` for the engine and the stores, and
`scripts/*.test.mjs` for the workflows and the release.

## Findings

"Accepted" means that the behavior is a stated choice;
[Residual risks](#residual-risks) says what follows from it.

| Id | Severity | Finding | Resolution |
|---|---|---|---|
| G-01 | high | The step budget did not count events outside a window or the members of compared sets, so one decision could run for minutes without reaching it. | Fixed. All work of a decision is charged to one budget. |
| G-02 | medium | `PostgresEngine.process` checked the event at the call but stored and decided whatever the object held later, which gave a wrong allow when a caller reused the object. | Fixed. The event is copied once, at the call. |
| G-03 | medium | `onPolicyError: 'skip'` also skipped a `forbid` stopped by an engine limit, an internal error or a provider failure. | Fixed. Only a Cedar evaluation error can be skipped. |
| G-04 | medium | A refused history-only event was only a return value, and one clock served all keys, so a later `forbid` that needed the lost event did not fire. | Fixed. A lost event opens a gap that denies its key, and time is per key. |
| G-05 | medium | One GitHub credential can create a release tag, approve the release environment and change the repository's settings. | Accepted. The workflow only stages a version; publishing it needs a second factor on npmjs.com. |
| G-06 | medium | A retry with an idempotency key returned a stored allow that a fresh decision would deny, at any age and after a policy change. | Accepted within bounds. The replay needs the same policies and providers, an age of at most `maxReplayAgeSeconds`, and a key without a gap. |
| G-07 | medium | One principal could fill the in-memory history for everyone. | Fixed. History limits are per partition key, with separate caps for the store. |
| G-08 | medium | The Postgres store had no limit in bytes, so large events on one key could exhaust the process's heap. | Fixed. One event and one key's window are bounded in both stores. |
| G-09 | low | The trace reader and the conformance check accepted values that the reference refuses. | Fixed. The reader is a port of the reference's, except for timestamps beyond 2^53 - 1, which are refused. |
| G-10 | low | Values were checked by their tag and not their payload, so a malformed value compared unequal to everything and a `forbid` on it did not fire. | Fixed. A malformed value refuses the event. |
| G-11 | low | The in-memory engine read the caller's event more than once, so an accessor could answer differently each time. | Fixed. Each field is read once, and accessors are refused. |
| G-12 | low | The `processAsync` queue was unbounded, and each waiting decision held its own copy of the key's event list. | Fixed. The queue is bounded, and decisions on a key share one copy. |
| G-13 | low | Macro expansion was not bounded by the size of what it builds, so a tiny policy could take seconds or gigabytes to load. | Fixed. Expansion is charged as the reference charges it. |
| G-14 | low | Options and a test switch were read through the prototype chain. | Fixed. Options are read once, as own properties. |
| G-15 | low | Switches meant for this repository's tests shipped in the package and worked when imported by path. | Fixed. The package carries inert stubs, checked by `npm run pack:check`. |
| G-16 | low | The Postgres store read the definition it is bound to before it waited for the key lock, so a call could write under an old definition. | Fixed. The definition is read with the lock held. |
| G-17 | low | If the database clock jumps forward and back, the affected keys' time stands still and time-limited permits stay satisfied. | Accepted. The store reports it and does not deny. |
| G-18 | low | The package's name was advertised but not reserved on npm. | **Not yet.** The package is to be published as `@shelnutt2/dogwood-ts` and does not exist on npm. |
| G-19 | low | The workflow checker could be bypassed in many ways, one of which put other code in the publishing job. | Fixed. The checker is an allowlist, and the publishing job must match a committed description. |
| G-20 | low | The publishing job trusted a digest that the build job reported about itself. | Fixed. Two jobs build independently and must agree byte for byte. |
| G-21 | low | Any ancestor of `main` could be released, and a lower version could take the `latest` tag. | Fixed. Only the tip of `main` and a version above every published one pass. |
| G-22 | low | The release ran on whatever Node and npm were newest at the time. | Fixed. Both are pinned to exact versions. |
| G-23 | informational | Deeply nested policies, schemas and traces ended in a stack overflow instead of a proper error. | Fixed. The reference's nesting limits apply, and the error is a `DogwoodError`. |
| G-24 | informational | Some documents overstated or misdescribed the protections, and `process` could throw on input that is not an event. | Fixed. `npm run check:settings` compares the live settings with their document, and `process` refuses such input. |
| G-25 | informational | A group of small gaps in CI settings, the Postgres codec and provider limits. | **Partly fixed.** Lockfile sources are checked, and a confirmed commit stays confirmed. The rest is listed under residual risks. |
| G-26 | high | The trace reader took time quadratic in a run of white space. | Fixed. Every scan is linear, and a line has a maximum length. |
| G-27 | medium | The Postgres engine could fail to record that it had lost a history event, and the next request on the key was allowed. | **Partly fixed.** The engine that lost the event denies the key until the gap is written. Another engine does not know of it before then. |
| G-28 | medium | Size limits counted a fraction of what events cost in memory, so a store within its limits could exhaust the heap. | Fixed. Sizes are an upper estimate of heap, checked against measured heap. |
| G-29 | medium | `in` on an entity with many parents, and `like`, were charged far less than they cost. | Fixed. Ancestors are worked out once a decision, and `like` is linear and charged by what it reads. |
| G-30 | low | Three inherited property names on a polluted `Object.prototype` turned denies into allows. | Fixed. No read in the engine is answered by a prototype, which a test checks for every property read. |
| G-31 | low | The Postgres store counted encoded text, so the two stores refused different events. | Fixed. Both use the same size. |
| G-32 | low | Gaps were outside every limit, could be dated before the lost event, and were not opened for a malformed event when all history is one key. | Fixed. Gaps are counted, dated no earlier than the loss, and opened in that case. |
| G-33 | low | With `monotonicTime: false` and partition pins, `previous` and `since` could allow where the reference's replay denies, on a key whose timestamps go backwards. | Fixed; the reviewers have not re-tested it. Such a decision is denied with a reason. |
| G-34 | low | `MemoryStore.events()` handed out the stored objects, so changing one changed history for one evaluator and not the other. | Fixed. It returns copies. |
| G-35 | low | A pull request could silence the workflow linters, and nothing checked that a pinned action commit was a known one. | Fixed. Linter configuration and suppressions are refused, and action commits are on an allowlist. |
| G-36 | low | The Node and npm of the release jobs were identified by version and not by content. | Fixed; the reviewers have not re-tested it. The archive's SHA-256 is compared before anything in it is unpacked or run. |
| G-37 | low | The release procedure had the maintainer log in to npm on the development machine. | Fixed in `docs/releasing.md`, which says to do it elsewhere and to decline skipping the second factor. |
| G-38 | informational | The publishing job did not repeat the checks of the build jobs and could be re-run for 30 days. | Fixed. It checks the tag, `main` and the registry again, and refuses a second attempt. |
| G-39 | informational | The default step budget denied ordinary role-based policy sets, with four smaller points about gaps, replays and an environment variable. | Fixed. |
| G-40 | medium | One refused event with a very long principal id denied every key on every engine. | Fixed. A partition key is at most 4,096 characters. |
| G-41 | medium | Reading an entity with a very long id was slow and barely charged to the step budget. | Fixed. The id is read once a decision, and long values are charged by length. |
| G-42 | medium | Refused events of many principals denied everyone, and recovery took one call per key or a restart. | **Partly fixed.** One call clears every gap, and outcomes report the state. Enough refused events still deny everyone until the gaps are acknowledged or expire. |
| G-43 | low | A proxy array with a false length, made by code in the host process, put a live object into history. | Fixed. A length is read once and must be a length. |
| G-44 | low | Events held for decisions that wait on a provider were outside every byte limit. | Fixed. `maxPendingBytes` bounds them. |
| G-45 | informational | One trace line at the maximum length can take about ten seconds to read, although reading is linear. | **Not fixed.** |
| G-46 | low | Some malformed history events were refused without leaving a gap, so a later `forbid` did not fire. | Fixed. A gap is opened whenever the event's key can be read. |
| G-47 | medium | The reason kept with a gap held the whole refused text in memory, uncounted. | Fixed. Reasons are cut and copied. |
| G-48 | low | For a caller's own store that does not track gaps, a gap could clear while the lost event was still inside a window. | Fixed; the reviewers have not re-tested it. The gap is dated no earlier than the lost event. |

## Residual risks

### For a deployment

- **A gap denies, and enough gaps deny everyone** (G-04, G-42). One refused
  history event denies its partition key until it ages out of `max_horizon` or
  is acknowledged. With no partition pins that is every request. With pins, it
  takes refused events under very many principals, or a long database outage.
  Declare pins and `max_horizon`, do not let one party send events as others,
  and alert on `onRefused`, `storeWideGap` and `storeFull`.
  [stores.md](stores.md#what-refused-events-can-cost) has the numbers and the
  recovery.
- **With several Postgres engines, a loss is known only to the engine that had
  it until it is written** (G-27). Meanwhile another engine can allow on that
  key, and if the first engine is killed the gap is lost. Route a key's traffic
  through one engine, call `engine.close()` on shutdown, and alert on
  `gapError`. See [stores.md](stores.md#a-gap-that-cannot-be-written).
- **Some lost events leave no gap** (G-46). An event whose pinned field or
  principal cannot be read does not say whose it is. `onRefused` is the only
  signal.
- **A retry can return an allow that a fresh decision would deny** (G-06), for
  `maxReplayAgeSeconds` (300 by default). Your own code must choose the
  idempotency key. A change in a provider's code is seen only if you change
  `providers.version`.
- **A database clock that jumps ahead is reported, not denied** (G-17). Alert on
  `onClockSkew`.
- **A very long trace line holds the process** (G-45). `parseTrace` and
  `parseTraceLine` accept lines of up to 16,777,216 characters. If trace text
  comes from outside, refuse long lines before you parse them. Events passed as
  objects are not affected.
- **A decision that waits for a provider uses history as of its own request**
  (G-25). A revocation recorded while it waits affects later decisions, not that
  one. A provider's output is limited in each value and not in total, so
  provider code is trusted.
- **The Postgres store trusts its tables and its driver** (G-25). Whoever can
  write the tables can write history, and an edit made by hand can go unseen by
  an engine with a warm cache until `invalidateCaches()`. A driver result
  without a command tag counts as a commit; `pg` always sets one.
  `lockTimeoutMs` does not bound the wait for `pool.connect()`, so set
  `connectionTimeoutMillis` on the pool.
- **Code in the host process is trusted.** A polluted `Object.prototype` gave no
  looser decision in any run, but one polluted name left a Postgres call without
  an answer.

### For the supply chain

- **A release is only as safe as the maintainer's npm second factor** (G-05).
  Whoever holds an administrator's GitHub credential can create a tag, approve
  the release environment and change settings. They cannot make a staged version
  public. [repo-settings.md](repo-settings.md#the-npm-publish-environment) has
  the details, and how to keep that credential away from automation.
- **A green check does not vouch for a pull request that edits the checks.** The
  checker's tables and the description of the release workflow can be changed
  together with what they guard. Only reading the diff catches that.
- **Both release builds share the lockfile and the pinned actions**, so a
  poisoned development dependency would affect both alike (G-20).
- **Two staged versions approved out of order could move `latest` backwards**
  (G-38). Approve in order, and reject what is not wanted.
- **Smaller CI choices** (G-25): a pull request that is green against an old
  base can merge; the release build runs neither the Postgres tests nor a check
  that CI passed; the version of zizmor is updated by hand; secret scanning runs
  without its two optional extras; the OpenSSF Scorecard action runs a container
  named by a mutable tag, with a read-only token.

Of the project's CI security requirements, 34 are met, 3 partly met and none
unmet. The three: that a release tag is on `main` is checked by code of the
tagged commit itself; the release approval can be given with the credential that
creates the tag; and code-owner review covers only the release path and does not
bind pull requests from the code owner's own account.

## What was attacked and held

### Engine

- **Incremental evaluation against rescanning.** 270,000 generated traces,
  7,749,580 decisions, 0 differences.
- **Against the reference.** 7,530 generated traces with timestamps in order, 0
  differences. At `6e59729`, 6,000 generated and 4,000 mutated cases of the
  repository's own differential, 0 disagreements.
- **A lost event always denies.** 216,000 decisions under small limits, `prune`
  and stores without gap support, with events in order: no allow on a key that
  had lost an event inside `max_horizon`. With events out of order, the default
  store allowed only where the lost event had no usable timestamp.
- **Sizes against measured heap.** At `6e59729`, 200 random event shapes, none
  holding more heap than is counted. The worst shape built by hand held 1.03
  times its count, which is within the noise of the measurement.
- **Prototype pollution.** 3,708 property names probed; 6,690 runs in memory
  with polluted values, 8,920 with accessors or read-only members, and 1,053
  through Postgres: no looser decision.
- **Policies accepted by a shortcut in the type checker.** 114,000 generated
  policy sets, checked once for each class of request environment and in every
  environment: the same verdict and the same text.
- **Two values taken for one.** 1,920 decisions with long ids that differ in one
  place, 0 wrong; 36,000 pairs of provider arguments, 0 wrong.
- **Providers.** Late answers, double settlement, rejections, hanging promises
  and values of the wrong type all deny.

### Postgres store

- **An allow without a confirmed commit.** 96 fault-injection cases, none.
- **Injection and key confusion.** 15 hostile identifiers refused; 30 hostile
  entity ids gave 30 distinct keys; every value is a query parameter.
- **Serialization.** Simultaneous requests from several pools and processes gave
  exactly the permitted number of allows.
- **The window cache.** Ten scenarios with two engines, and eight points of
  commit failure: no wrong allow.
- **Lost events under failures.** 8 runs without acknowledgements and 36 with
  them, under failing statements and cut connections: every lost event was in a
  gap, pending, or returned to the caller.

### Package

- No route from the installed package to a test switch, on Node 22.0.0, 22.19.0,
  24.24.0 and 26.15.1.
- No runtime dependency, install script, source map, secret or machine path in
  the tarball.

### CI and release

- **Fork pull requests** reach no secret, no publishing identity and no release
  artifact. No workflow puts an expression inside a shell script.
- **The workflow checker** refuses all nineteen of the reviewers' bypasses. Of
  81 further attempts it refused 72; four of the nine that passed became G-35,
  and the others were harmless, such as an added comment. Its parser agreed with
  two others on 213,000 mutated files.
- **The publishing script** refused 16 hostile artifact directories and accepted
  the real tarball. Its last checks before staging refused 16 hostile cases.

## What was not tested

- **The release workflow has never run.** The exchange of identity with npm,
  staging, provenance and the approval pause are unexercised. The npm account
  was not visible to the reviewers.
- **Postgres**: no real failover, network partition, standby or connection
  pooler, and no version but 16.13. Most runs with several engines used one
  process.
- **Load-time rules and temporal semantics** were not read line by line. The
  evidence for them is the reference's corpora, the
  [validator audit](validator-audit.md) and the differentials
  ([testing.md](testing.md)).
- **Node 24 and 26** beyond the packaging checks.
- **The total size of a provider's output** was read in the code and not run.
- **The npm side of the release procedure** was checked against npm's
  documentation only.
