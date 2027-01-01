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
- `npm run pack:check` now also proves that no shipped file imports a package,
  that `dogwood-ts/postgres` loads and works without `pg` installed, that
  nothing but the two entry points can be imported, and that validation cannot
  be skipped through the Postgres entry point either.

### Changed

- `Engine.processAsync` appends its event before it returns, so history has
  the order of the calls whichever of `process` and `processAsync` made them.
  Decisions are reached one at a time per partition key instead of one at a
  time per engine: different keys no longer wait for each other. A `process`
  call made while `processAsync` decisions are outstanding is now recorded in
  call order (before, it was recorded ahead of calls still queued). No
  verdict changes for calls that were already made in order through
  `processAsync` alone.
- "timestamp went backwards" is now checked by the store, after the event's
  fields. An event with a backwards timestamp and another fault is refused for
  the other fault; it is refused either way.

[Unreleased]: https://github.com/Shelnutt2/dogwood-ts/commits/main
