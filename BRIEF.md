# Brief: build out dogwood-ts

From Seth, written 2027-01-01. Read this and `CLAUDE.md` before doing anything.

## Your job

You are responsible for turning this prototype into a complete, production-grade,
publishable TypeScript implementation of the Dogwood policy language. The files
in this zip are the reference: keep their semantics and fail-closed behaviour,
and build everything that is missing. You own the result end to end.

Done means all of these are true and shown by commands anyone can rerun:

1. Every Dogwood reference case passes (see "Conformance"). Zero wrong verdicts.
2. Benchmarks exist, have been run, and show it scales (see "Performance").
3. The public repo `Shelnutt2/dogwood-ts` exists with hardened CI (see "CI security").
4. The package is ready to publish to npm. Do not publish without Seth's go-ahead.

## How to work

- The main agent runs on Fable (`claude-fable-5-2`) and is the orchestrator. It
  owns the plan, the task breakdown, integration, review and final verification.
- Build with sub-agents. Give each one a scoped task with a written acceptance
  test. Suggested workstreams, run in parallel where they do not collide:
  - A. Packaging, repo setup and CI security
  - B. Information providers and the provider corpora
  - C. Cedar type checking and validator parity with the reference
  - D. History store interface, in-memory store, Postgres store
  - E. Incremental evaluation and the benchmark suite
  - F. Differential, property and fuzz testing against the reference
  - G. Independent security review of the CI and the engine, by an agent that
    wrote none of the code it reviews
- Every change lands by pull request and must keep conformance at zero wrong
  verdicts. The orchestrator verifies a sub-agent's claim by rerunning its
  acceptance test, not by reading its report.
- Keep `STATUS.md` current: conformance counts, benchmark numbers, open issues,
  and anything you could not do. Never report a number you did not produce by
  running something. Say plainly what is untested.
- If you cannot do something yourself (create the repo, change a repo setting,
  configure npm), stop that item and give Seth an exact checklist. Do not work
  around a permission or a control.

## Scope: build everything

The prototype has a parser, macro expansion, validator, Cedar evaluator,
temporal evaluator and an in-memory engine. Still to build:

- **Information providers.** The reference runs providers as Rhai scripts. Design
  a TypeScript provider interface (typed arguments and output, declared output
  methods, timeouts, errors deny). 117 reference cases depend on this.
- **Cedar type checking** for plain `when { ... }` conditions, so that the three
  must-reject cases still accepted are rejected for the right reason.
- **Validator parity.** 14 corpus cases give the right verdict but are refused by
  our validator. Build the reference and find out exactly what its validator
  does with each. Match it. Keep "a set that fails validation does not load" as
  the default, with the no-validation path available only to the test harness.
- **History store.** A store interface; the in-memory store; a Postgres store
  where append and decide happen in one transaction, decisions on one partition
  key are serialized, events are stamped by the database, and retention follows
  `max_horizon`. Ship Postgres as a separate entry point with `pg` as an optional
  peer dependency, so the core keeps zero runtime dependencies.
- **Incremental evaluation**, so a decision does not rescan its whole window.
- **A real package build:** compiled ESM plus type declarations in `dist`, an
  `exports` map, a `files` allowlist, and a stated Node support range.
- **Docs:** README, API reference, SECURITY.md, CONTRIBUTING.md, CHANGELOG.md.
  Keep LICENSE (Apache-2.0) and NOTICE accurate. This is an independent
  implementation, not affiliated with AWS.

## Conformance: all reference cases

- Pin the Dogwood reference at commit `51a1647ba86f7d6235d7ec6a8dc417de015abbb6`
  (https://github.com/dogwood-policy/dogwood). If you move the pin, say so and
  rerun everything.
- Targets, all at 100% with zero wrong verdicts: temporal (589), macros (155),
  mixed (28), provider-only (94), documentation examples (59), must-reject (262),
  and Cedar's request corpus (59,736 requests, matching the decision and the
  determining policies). Current results are in README.md.
- For provider cases, decide between porting the corpus's Rhai providers to
  TypeScript fixtures and interpreting a Rhai subset. Say which you chose and
  what that does and does not prove.
- Add differential tests: build the reference interpreter from source, and also
  try `@aws/dogwood-wasm`, then compare verdicts on generated policies and
  traces, not only on the shipped corpora.
- A case that does not pass is listed by name with its reason. No silent skips.
  Never weaken validation or a fail-closed path to make a case pass.
- The corpora are third-party data. Fetch them at the pinned commit in CI or
  vendor them with their licences and notices (the Cedar corpus directory has
  its own LICENSE and NOTICE). Never execute anything from them.

## Performance: measure it and make it scale

- Build a benchmark suite and commit its results with the machine details.
- Measure decision latency (p50, p99, max), throughput, memory and policy load
  time across: events per key from 100 to 1,000,000; policy sets from 10 to
  10,000 rules; short and long windows; aggregation-heavy rules; many keys in
  parallel; and the Postgres store under concurrent writers.
- Compare with the reference interpreter and the wasm build where you can.
- Propose latency targets to Seth early. Starting point: single-digit
  milliseconds at p99 for typical rules on large histories. Report what you
  actually get.
- Worst cases must stay bounded. Keep the step budget. Add depth limits so a
  deeply nested policy, schema or trace raises an error and never overflows the
  stack. Keep pattern matching linear-time. Fuzz every parser for crashes and
  hangs.
- Add a performance check to CI that catches large regressions without being
  flaky on shared runners.

## Repo and npm

- Create the public repo `Shelnutt2/dogwood-ts`, Apache-2.0.
- Assume we will publish an npm package. Check that the name `dogwood-ts` is
  free; if not, propose a scoped name. Prepare releases, verify with
  `npm pack` and `npm publish --dry-run`, and stop there until Seth says go.
- Publish only through npm trusted publishing (OIDC) with provenance. No
  long-lived npm token and no signing key is ever stored in the repo, in
  Actions secrets or in a workflow.

## CI security: take extra care

Assume hostile pull requests from forks, poisoned dependencies and compromised
third-party actions. Nobody may be able to dump a secret or a signing identity.

- **No secrets reachable from pull requests.** PR workflows use `pull_request`
  only, with a read-only token and no secrets. Never use `pull_request_target`
  or `workflow_run` to build or run code from a pull request.
- **Least privilege.** `permissions: {}` at the top of every workflow, then the
  minimum per job. Only the publish job gets `id-token: write`.
- **Pin every action to a full commit SHA**, with the version in a comment, and
  let Dependabot propose updates. Prefer GitHub's own actions. Restrict the repo
  to an allowlist of actions.
- **No injection.** Never put `${{ github.event.* }}`, branch names, titles or
  any other attacker-controlled value inside a `run:` script. Pass them through
  `env:` and quote them.
- **Checkout with `persist-credentials: false`.**
- **Dependencies.** Committed lockfile, `npm ci --ignore-scripts`, zero runtime
  dependencies, as few dev dependencies as possible.
- **Release is separate and protected.** It runs only from a protected tag on
  the protected default branch, inside a GitHub Environment that requires
  Seth's approval. It builds from the tagged commit with no cache and never
  uses artifacts or caches written by PR workflows.
- **Repo settings.** Default token read-only; Actions may not create or approve
  pull requests; fork PR workflows need approval for every outside contributor;
  branch and tag rulesets that block force-pushes and direct pushes to main;
  CODEOWNERS on `.github/` so workflow changes need Seth's review.
- **Scanning.** Secret scanning with push protection, Dependabot alerts,
  CodeQL, OpenSSF Scorecard, and a workflow linter (zizmor or actionlint) that
  fails CI on unsafe workflow patterns.
- **No self-hosted runners.**
- **Hygiene.** No `set -x` and no environment dumps in any job that holds a
  token. Nothing uploads `.npmrc`, the environment or the workspace root as an
  artifact.
- Workstream G reviews every workflow against this list before the first
  release and writes its findings to `STATUS.md`.

## Rules that do not bend

- Fail closed. Anything that cannot be evaluated is a deny with a reason.
- Evaluation semantics follow the reference interpreter. Check its source
  before changing behaviour, and record each deliberate difference in README.
- Do not publish to npm, cut a release or change repo visibility beyond what is
  written here without asking Seth.
