# Security policy

dogwood-ts is an authorizer: it decides whether a request is allowed. A bug
that makes it allow something it should deny is a vulnerability.

## Reporting a vulnerability

Report privately through GitHub:
**<https://github.com/Shelnutt2/dogwood-ts/security/advisories/new>**
(the repository's **Security** tab, then **Report a vulnerability**). Do not
open a public issue or pull request, and keep exploit details out of commit
messages.

A useful report has:

- the policies, schema, event schema and sequence of events (a trace is
  ideal), reduced as far as you can;
- what the engine decided, what you expected, and why: the Dogwood reference
  interpreter's verdict, or the language semantics;
- the dogwood-ts version or commit, and the Node version.

One person maintains this project, so no response time is guaranteed. A bug
that allows what should be denied is fixed before any other work. You are
credited in the advisory unless you ask not to be.

## Supported versions

Security fixes go into the latest release only; before 1.0.0 no older line is
maintained. No version has been published to npm yet. Supported Node versions
are those in `engines` in `package.json` (22 and later) that Node.js itself
still supports.

## Security model

**Trusted:** the host process, whoever writes the policies and schemas, the
implementations of information providers, the source of timestamps, and a
history store you supply. Code that can replace the package's modules or the
`pg` pool can do anything.

**Not trusted:** the content of events and traces. Input from an attacker must
not cause a wrong allow, unbounded time or memory, a stack overflow, or a
pattern match that is not linear-time.

**What fails closed.** Anything the engine cannot evaluate is a deny with a
reason: an evaluation error, a provider failure or timeout, a store failure,
an exhausted step budget, a size or history limit. A policy set that fails
validation does not load, and the published package has no way to skip
validation. When an event that is not a request is refused, later decisions on
its partition key are denied until the [history gap](README.md#history-gaps)
is settled. With the Postgres store, an allow is returned only after a
confirmed commit.

Options and events are read as own properties, so a polluted
`Object.prototype` does not change a decision.

### What counts as a vulnerability

- **A wrong allow.** `allowed: true` where the reference semantics deny: a
  `forbid` that should fire and does not, or a `permit` that fires without its
  condition holding.
- **Failing open.** An error, limit or unexpected input that ends in an allow,
  or in no decision that a caller could mistake for one.
- **Broken history.** Events silently dropped, altered or reordered, history
  leaking between partitions, retention that forgets events a window still
  needs, or a stored allow replayed after the policies changed or outside the
  replay age.
- **Denial of service** from an event, trace, policy or schema. What only a
  policy author controls is lower severity, but in scope.
- **The supply chain.** Anything that lets code reach a published package
  without review, or exposes a credential or the publishing identity.

### What does not

- A wrong deny, unless an attacker can use it to deny service to others. Open
  an ordinary issue.
- A policy that allows more than its author meant.
- Behavior listed under "Deliberate differences from the reference" in
  [README.md](README.md). If one of them allows something the README does not
  say it allows, that is a vulnerability.
- Running with a safety option turned off: `onPolicyError: 'skip'`,
  `onHistoryGap: 'report'`, `monotonicTime: false`, or a limit of `Infinity`.
- An idempotency key chosen by the party being authorized. It must come from
  the trusted caller.
- A bug in the Dogwood reference: report it to
  <https://github.com/dogwood-policy/dogwood>. If dogwood-ts reproduces unsafe
  behavior, report it here as well.

## What an integrator must do

1. **Act only on `decision.allowed === true`, and look at `recorded`.** A
   refused event returns `recorded: false` and a reason; it does not throw.
   Pass `onRefused`, so that no refusal goes unseen.
2. **Settle history gaps.** Find the gap with `engine.gaps()`, establish what
   the lost event was, replay it if you can, then call
   `engine.acknowledgeGap(key, gap)` with the gap you looked at. Acknowledging
   without replaying accepts decisions on history that lacks the event.
3. **Alert on what gaps do not cover.** With partition pins, an event that
   cannot be attributed to a key opens no gap: alert on every refused event
   that was not a request and has neither `gap` nor `gapError`. Alert too on
   the first outcome with `storeWideGap` or `storeFull`, which means that keys
   that lost nothing are being denied, and log `outcome.lostKey`, the only
   record of which key lost the event.
4. **Declare partition pins.** Whoever can get one history event refused can
   deny decisions on its key, and without pins that key is everyone's.
   [docs/stores.md](docs/stores.md#what-refused-events-can-cost) has what it
   takes to deny everyone when there are pins.
5. **With your own history store, implement the gap methods** (`openGap`,
   `acknowledgeGap`, `gaps`, `gap`). Otherwise only the engine that lost an
   event denies on its account, and only while its process lives.
6. **With the Postgres store, watch for gaps that could not be written**
   (`outcome.gapError` with `pending: true`; `engine.pendingGaps()`). Until the
   engine that lost the event writes the gap, **other engines on the store do
   not know of it and may allow**. If that engine stops first, the gap is lost.
   Call `await engine.close()` on shutdown and treat what it returns as an
   incident. If that window is not acceptable, route each key through one
   engine ([docs/stores.md](docs/stores.md#a-gap-that-cannot-be-written)).
7. **Give the process the heap its limits assume.** The defaults fit
   `node --max-old-space-size=1024`. A process that runs out of heap aborts,
   and an in-memory history goes with it. Raise limits and heap together
   ([Limits](README.md#limits)).
8. **Keep the clock that stamps events honest**: in memory the `ts` you supply,
   with Postgres the database server's clock. A step forwards expires history
   early and freezes the affected keys until real time catches up. The
   Postgres store reports it (`clockAheadSeconds`, `onClockSkew`) and cannot
   undo it.

## Supply chain

- The package has no runtime dependencies and no install scripts. `pg` is an
  optional peer dependency that the caller supplies.
- Releases are staged on npm from GitHub Actions by trusted publishing, and
  become public only when a maintainer approves them with a second factor.
  There is no npm token or signing key to steal.
- Each release carries provenance that names this repository,
  `.github/workflows/release.yml`, the tag and the commit, and the tarball can
  be rebuilt to the same bytes.
  [Verifying a published version](docs/releasing.md#verifying-a-published-version)
  has the commands. A version without that provenance did not come from this
  project: please report it. The exceptions are the placeholders `0.0.0-stage`
  and `0.0.0-bootstrap.0`, which hold no code of this project; do not install
  them.
- Workflows follow the rules in [CONTRIBUTING.md](CONTRIBUTING.md#ci-security),
  which CI enforces. [docs/repo-settings.md](docs/repo-settings.md) lists the
  GitHub settings behind them and what they do not enforce: no approval is
  required to merge, and required code-owner review does not bind pull
  requests opened by the code owner.
