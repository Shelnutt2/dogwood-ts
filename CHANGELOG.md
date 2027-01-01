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
- A release workflow that publishes only through npm trusted publishing
  (OIDC) with provenance, from a protected tag, after approval.
- `npm run lint:workflows`, which enforces the workflow security invariants,
  alongside zizmor, actionlint, CodeQL, OpenSSF Scorecard and dependency
  review.
- `SECURITY.md`, `CONTRIBUTING.md`, `docs/repo-settings.md` and
  `docs/releasing.md`.

[Unreleased]: https://github.com/Shelnutt2/dogwood-ts/commits/main
