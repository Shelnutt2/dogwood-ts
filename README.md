# dogwood-ts

A TypeScript implementation of [Dogwood](https://github.com/dogwood-policy/dogwood),
the policy language that extends Cedar with conditions over event history
("allow this payment only if someone else approved it in the last hour").

No runtime dependencies. About 3,900 lines of source. Runs TypeScript directly on Node 22.18+.

## Status

Measured against Dogwood's own test corpora at commit `51a1647`:

| Corpus | Result |
|---|---|
| Temporal (589 cases) | 579 pass; 10 more give the right verdicts but are policies this engine's validator refuses to load (see below) |
| Macros (155) | 155 pass |
| Mixed Cedar + temporal (28) | 24 pass, 4 right-but-refused |
| Documentation examples (59) | 59 pass |
| Provider-only (94) | 94 pass |
| Policies that must be rejected (262) | 259 rejected, 3 accepted |
| Cedar's integration corpus (7,467 policy sets, 59,736 requests) | all agree, on both the decision and which policies determined it |

No case produces a wrong verdict. Reproduce with:

    DOGWOOD_REPO=/path/to/dogwood npm run conformance

## Install

Not yet published to npm. Once it is:

    npm install dogwood-ts

The package is ESM only, ships compiled JavaScript with type declarations, has
no runtime dependencies and runs no install scripts. Every release is
published from GitHub Actions with npm provenance; see `SECURITY.md` for how
to verify one.

### Node support

`engines` is `node >=22`. On 2027-01-01 the Node.js release lines still in
support were 22 (until 2027-04-30), 24 and 26; lines that have reached end of
life get no security fixes and are not supported by an authorizer. CI runs the
full suite on the latest 22, 24 and 26, and also installs and runs the
compiled package on Node 22.0.0, the oldest version `engines` admits.

Developing in this repository needs Node 22.18 or later, because the tests run
the TypeScript sources directly. The published JavaScript does not.

## Use

```ts
import { Engine, parseTraceLine } from 'dogwood-ts';

const engine = new Engine({ policies, schema, eventSchema }); // throws if anything is invalid

const outcome = engine.process(event);       // events in the order you observe them
if (outcome.decision?.allowed === true) runTheTool();
```

`process` records the event and, for decision kinds (`request` by default),
returns a verdict. Feed it the `response` and `error` events too: they are the
history later requests are judged against. `test/engine.test.ts` has a worked
example (separation of duty plus an hourly spending cap).

## Information providers

`Ns::Fn(...)` calls in Cedar conditions (and `guardrails` that call them) are
answered by TypeScript functions you register, declared by the reference's
`providers.json`. Asynchronous ones need `engine.processAsync(event)`. A
provider that throws, times out or returns something other than its declared
type denies the request. [docs/providers.md](docs/providers.md) has the API,
the rules, the differences from the reference (which runs Rhai scripts), and
how the provider corpora are checked.

## Not supported

- **Cedar's type checker.** Temporal conditions are type-checked against the
  schema; plain Cedar `when { ... }` expressions are not. The three must-reject
  cases still accepted are all of this kind (for example comparing an entity
  attribute with `5`).
- **Policy templates** (`?principal`), and the formatter, LSP and CLI.

## Deliberate differences from the reference

- **A policy that errors denies the request.** Cedar skips an erroring policy,
  which can silently drop a `forbid`; Cedar's type checker normally rules that
  out, and this engine has none. Set `onPolicyError: 'skip'` for Cedar's behaviour.
- **Validation always runs.** The reference lets you authorize against an
  unvalidated policy set; here the constructor refuses. That is why 14 corpus
  cases are "right but refused": the reference's own validator rejects them too.
- **Timestamps may not go backwards**, history is capped (`historyLimit`), and
  evaluation has a step budget. Each one fails closed and is reported.

### Information providers

[docs/providers.md](docs/providers.md#differences-from-the-reference) has each
of these in full, under the same numbers.

1. Providers are TypeScript functions you register, not Rhai scripts; a
   script in `providers.json` is ignored and nothing is sandboxed.
2. A policy set that calls a provider or method with no registered
   implementation does not load. The reference fails each decision instead.
3. `providers.evaluation: 'reached'` runs a provider call only when evaluation
   reaches it. The default runs every call for every decision, as the
   reference does.
4. **Verdict-affecting, awaiting the owner's decision.** An argument path that
   is absent is absent. The reference instead reads a top-level context
   attribute with the same last name (`context.input.note` missing reads
   `context.note`); its Lean specification does not, and this follows the
   specification. Both accept such a policy set and can decide it differently.
   `REFERENCE_CONTEXT_FALLBACK` in `src/providers.ts` switches it.
5. A `decimal("…")` provider argument whose text Cedar does not accept is
   rejected at load. The reference passes the text on; its specification says
   the argument is absent.
6. Equal provider calls within one decision share one invocation. The
   reference evaluates each call site.
7. A provider decimal has at most four fractional digits, as in Cedar. A Rhai
   script can return a wider one, which the reference then rejects.
8. A key written twice anywhere in `providers.json` is an error. The reference
   rejects only some repeats.
9. Diagnostics are worded like the reference's, without line and column, and
   with the provider named where the reference names the policy.
10. Output size limits count UTF-16 code units and entries, not Rhai's bytes
    and elements, and arguments are not size-limited.

## Before relying on it

- History lives in memory, in one process. After a restart, replay your stored
  events through `process` before serving requests: with an empty history a
  `permit` gated on the past denies, but a `forbid` gated on the past does not fire.
- Evaluation rescans the window on every request. Fine for thousands of events
  per key; not yet built for millions. Declare `max_horizon` in the event schema
  so old events are dropped.
- Two engines do not share history. Several gateway replicas need one shared,
  ordered store, which this does not provide yet.
- It has been tested against the corpora above and has had no independent
  security review.

## Build and test

    npm ci --ignore-scripts
    npm run typecheck        # src/ alone, then src/ and test/ with Node's types, then scripts/
    npm test                 # every test/**/*.test.ts, with node --test
    npm run build            # compiled ESM and .d.ts files in dist/
    DOGWOOD_REPO=/path/to/dogwood npm run conformance
    npm run pack:check       # inspects, installs and exercises the npm tarball
    npm run lint:workflows   # CI security invariants, with their own tests

The only dev dependencies are `typescript` and `@types/node`, pinned to exact
versions. `CONTRIBUTING.md` has the rules for changes, `docs/releasing.md` the
release procedure, and `docs/repo-settings.md` the GitHub settings the CI
design relies on.

## Attribution

Dogwood is by Amazon Web Services, Apache 2.0. This is an independent
implementation; see `NOTICE`.
