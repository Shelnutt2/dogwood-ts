# Security policy

dogwood-ts is an authorizer. It decides whether a request is allowed, and it is
built to fail closed: anything it cannot evaluate is a deny with a reason. A
bug that makes it allow something it should deny is a vulnerability, and is
treated as one.

## Reporting a vulnerability

Report privately through GitHub:
**<https://github.com/Shelnutt2/dogwood-ts/security/advisories/new>**
(the repository's **Security** tab, then **Report a vulnerability**).

Please do not open a public issue or pull request for a suspected
vulnerability, and do not include exploit details in a commit message.

A useful report has:

- the policies, schema, event schema and the sequence of events (a trace is
  ideal), reduced as far as you can;
- what the engine decided and what you expected, with the reason: the Dogwood
  reference interpreter's verdict, or the language semantics;
- the dogwood-ts version or commit, and the Node version.

This project is maintained by one person, so there is no guaranteed response
time. A bug that allows what should be denied is fixed before any other work.
You will be credited in the advisory unless you ask not to be.

## Supported versions

Nothing has been published to npm yet. Once releases exist:

| Version | Security fixes |
|---|---|
| Latest release | Yes |
| Older releases | No. Upgrade to the latest release. |

Before 1.0.0 there are no maintained older lines. Supported Node versions are
the ones in `engines` in `package.json` (currently Node 22 and later, limited
to release lines that Node.js itself still supports).

## What counts as a vulnerability

**Wrong allows and dropped forbids.** Any input for which the engine returns
`allowed: true` when the policies, under the reference semantics, deny. That
includes a `forbid` that should fire and does not, a `permit` that fires
without its condition holding, and any disagreement with the Dogwood
reference interpreter that errs toward allowing.

**Failing open.** Any error, limit or unexpected input that results in an
allow, or in no decision that a caller could mistake for one. Examples: an
evaluation error that skips a `forbid`; a policy set that fails validation
and loads anyway (the published package has no way to skip validation; the
repository's tests do, through a module that is not shipped); a step budget,
history limit or depth limit that, when reached, allows instead of denying;
an allow on a partition key with an open history gap under the default
`onHistoryGap: 'deny'`; an engine limit or provider failure skipped by
`onPolicyError: 'skip'`.

**History integrity.** Anything that lets the history a decision depends on
differ from the events the engine accepted: events silently dropped or
reordered, history leaking between partitions, an event accepted with a
timestamp earlier than its partition key's last one, retention that forgets
events a policy's window still needs, a stored event that differs from the
one that was checked, a stored allow replayed for an idempotency key after
the policies changed or outside the replay age.

**Denial of service from untrusted input.** Events and traces are often
attacker-influenced. An event, trace, policy or schema that causes unbounded
time or memory, a stack overflow, or a pattern match that is not linear-time
is a vulnerability. Inputs only a policy author controls are lower severity,
but still in scope.

**The supply chain.** Anything that would let code reach a published package
without review, or expose a credential or the publishing identity: a workflow
pattern a pull request could exploit, a way around the release approval, a
published tarball that does not match its provenance, a file in the package
that should not be there.

### Not vulnerabilities

- **A wrong deny.** It is a bug and should be fixed; please open an ordinary
  issue. It becomes a security issue only if it can be triggered by an
  attacker to deny service to others.
- **A policy that allows more than its author meant.** The engine evaluates
  what was written.
- **Behaviour listed under "Deliberate differences from the reference" in
  README.md.** Most of those deny where the reference allows. Three do not,
  and each is stated there: a request that is refused (stamped behind its
  key's clock, stamped beyond 2^53, or over a limit) is denied but is not in
  history, where the reference records some of them, so a later policy that
  forbids on past attempts does not see it; a refused history-only event is
  missing from history; and with `onHistoryGap: 'report'` nothing denies the
  key on account of that missing event. A report that one of these allows
  something the README does not say it allows is a vulnerability.
- **Running with the safety options turned off** (`onPolicyError: 'skip'`,
  `onHistoryGap: 'report'`, `monotonicTime: false`, limits set to `Infinity`).
  They exist for Cedar compatibility, for the reference's behaviour and for
  replaying recorded traces, and are documented as unsafe. Validation cannot
  be turned off.
- **An idempotency key chosen by the party being authorized.** A key names
  one request and returns its stored verdict again; it must come from the
  trusted caller (docs/stores.md, "Idempotent retries").
- **A host process that is already compromised.** Options and events are read
  as own properties, so a polluted `Object.prototype` does not change a
  decision, but code that can replace the package's modules or the `pg` pool
  can do anything.
- **Bugs in the Dogwood reference itself.** Report those to
  <https://github.com/dogwood-policy/dogwood>. If dogwood-ts reproduces the
  reference's behaviour and that behaviour is unsafe, report it here as well.

## What a deployment must do

The engine fails closed on what it is given. Three things are the caller's:

- **Act only on `decision.allowed === true`, and look at `recorded`.** A
  refused event returns `recorded: false` and a reason; it does not throw.
  Pass `onRefused` so that no refusal goes unseen.
- **Handle history gaps.** A history-only event that is refused leaves a gap
  on its partition key, and by default decisions on that key are denied
  (`code: 'history-gap'`) until the gap ages out of `max_horizon` or an
  operator acknowledges it. The procedure: find the gap (`engine.gaps()`; the
  refused event and the reason went to `onRefused`), establish what the lost
  event was, replay it if it can be corrected, and then call
  `engine.acknowledgeGap(key, gap)` with the gap you looked at, which leaves it
  alone if another event was lost since. Acknowledging without replaying means
  accepting decisions on history that lacks the event. With partition pins,
  an event whose pinned field, or the principal it mirrors, is missing,
  unreadable or contradictory cannot be attributed to a key: it opens no gap
  and is only reported, so alert on every refused event that was
  not a request and has neither `gap` nor `gapError`. (With no pins there is one key, and every refused
  event that is not a request opens the gap on it.) When there is no room to
  record which key lost an event, the gap is store-wide (`key: '*'`) and
  denies more than one key until it is acknowledged or ages out. Alert on the
  first outcome with `storeWideGap` or `storeFull`: keys that lost nothing are
  then being denied. `engine.acknowledgeGaps()` clears every gap in one call,
  and recovers a store that is full of them without a restart. A store-wide
  gap stands for losses whose keys only their outcomes say
  (`outcome.lostKey`): log them, and settle them before acknowledging `*`.
- **Know what someone who can get history events refused can do.** One such
  event denies its own key. With no partition pins that is everyone, and one
  malformed event, or one `process(null)`, is enough: declare pins. With pins,
  denying everyone takes refused events on many distinct keys: about 699,000
  with the default in-memory store (60,500 if every id is as long as an id may
  be), 10,001 with a store of your own that tracks no gaps, and with Postgres
  10,001 through one engine while the database is unreachable (reachable, no
  number does it). Each took under nine seconds to send. An event is
  attributed only to the principal of its own request, so this takes a host
  that lets one party send events as many. docs/stores.md ("What refused
  events can cost") has the measurements and how each is recovered.
- **With a history store of your own, have it track gaps** (`openGap`,
  `acknowledgeGap`, `gaps`, `gap`; docs/stores.md, "The interface"). For a
  store that does not, the engine keeps each gap itself and denies on its
  account (`outcome.gapError` with `held: true`), but only that engine does,
  and only while its process lives: another engine on the same store, or the
  same one after a restart, decides over history that lacks the event and is
  not denied for it.
- **With the Postgres store, watch for a gap that could not be written**
  (`outcome.gapError` with `pending: true`; `engine.pendingGaps()`). The
  engine that lost the event keeps the gap in memory, denies that key itself
  and writes the gap as soon as the database lets it. Until then: another
  engine on the same store does not know of a pending gap. Between the moment
  an engine fails to record a history event and the moment that engine writes
  the gap (its next call on the key, or its background retry, whichever first
  reaches the database), a decision on that key made by a different engine is
  made over history that lacks the event and is not denied on its account. If
  the engine holding the pending gap stops before writing it, the gap is
  lost: `close()` returns it, and a process that is killed reports nothing.
  Call `await engine.close()` when a process stops and treat what it returns
  as an incident; route a key's traffic through one engine if that window is
  not acceptable.
- **Give the process the heap its limits assume.** Sizes are estimates of
  heap, and the defaults (an in-memory store of at most 512 MiB, and 256 MiB
  that waiting `processAsync` decisions may hold beside it; with
  Postgres, 128 MiB of cached events and 64 MiB for a window) fit a 1 GiB
  heap (`node --max-old-space-size=1024`). A process that runs out of heap
  aborts, and an in-memory history is gone with it. Raise the limits and the
  heap together (README.md, "Limits").
- **Keep the clock that stamps events honest.** In memory that is the `ts` you
  supply. With the Postgres store it is the database server's clock: a step
  forwards expires history early and freezes the affected keys' time until
  real time catches up, which the store reports (`clockAheadSeconds`,
  `onClockSkew`) but cannot undo.

README.md ("History gaps", "Limits") and docs/stores.md have the details.

## Verifying a release

No version has been published yet. This section describes how releases will
be made and how to check one.

A release is staged on npm from GitHub Actions by npm trusted publishing
(OIDC), and becomes public only when the owner approves the staged version on
npmjs.com with a second factor. There is no npm token and no signing key to
steal, and the package is set to refuse tokens. Every released version
carries an npm provenance attestation that names this repository, the
workflow `.github/workflows/release.yml`, the tag, and the commit it was
built from. The one exception is a placeholder: the package was created
before its first release, so the registry may list `0.0.0-stage` or
`0.0.0-bootstrap.0`. Those hold no code of this project and have no
provenance; do not install them.

To check a version, from a checkout of its tag:

    git clone https://github.com/Shelnutt2/dogwood-ts && cd dogwood-ts
    git checkout v<x.y.z>
    node scripts/verify-published.mjs <x.y.z>
    node scripts/repro-check.mjs --expect <the sha256 the previous command printed>

and, in a project that has the package installed:

    npm audit signatures

Each does a different job, and none replaces another:

- `npm audit signatures` verifies that the registry's signature and the
  provenance attestation are genuine. It does not tell you which repository
  the attestation names.
- `scripts/verify-published.mjs` reads the attestation and requires that it
  is about exactly the bytes the registry serves and that it names this
  repository, `release.yml`, the tag `v<x.y.z>` and the commit your checkout
  has for that tag. It does not verify the signature.
- `scripts/repro-check.mjs` rebuilds the tarball from that commit, twice, and
  requires the published SHA-256. The tarball is reproducible, so the bytes
  on npm can be checked against the source, not only against a statement
  about them.

`docs/releasing.md` ("Verifying a published version") has the details. A
version without provenance (other than the placeholders above), with
provenance naming a different repository, workflow or ref, or that does not
rebuild to the same bytes, did not come from this project's release process.
Please report it.

The package has no runtime dependencies and no install scripts.

## How this repository is protected

- `docs/repo-settings.md`: the GitHub settings the design relies on, a
  command to read each one, and `npm run check:settings`, which compares them
  all with the live repository. The document also says plainly what is not
  enforced: no approval is required to merge, and the code-owner rule on the
  release workflow binds only pull requests that the owner's account did not
  author, so today the owner's own reading of those changes, before he tags
  and before he approves a release, is what protects them. It says how
  strong the release approval is while agent sessions hold the owner's
  credential, and that a separate identity for them is required before the
  first release.
- `docs/releasing.md`: the release procedure, the npm configuration, and what
  the checks inside the release workflow do and do not protect.
- `scripts/check-workflows.mjs`: the workflow invariants CI enforces, written
  as allowlists. `release.yml`, the only workflow that can obtain a publishing
  identity, must match a committed description of itself exactly. Every
  action must be the commit recorded for it, the Node and npm a release runs
  on are compared by content with committed digests, and nothing in the
  repository may configure or silence the linters.
- `scripts/check-lockfile.mjs`: every dev dependency comes from the public
  npm registry, at its own URL, with a SHA-512 integrity value.
