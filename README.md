# dogwood-ts

A TypeScript implementation of [Dogwood](https://github.com/dogwood-policy/dogwood),
the policy language that extends Cedar with conditions over event history
("allow this payment only if someone else approved it in the last hour").

No runtime dependencies. About 3,900 lines of source. Runs TypeScript directly on Node 22.18+.

## Status

Measured against Dogwood's own test corpora at commit `51a1647`:

| Corpus | Result |
|---|---|
| Temporal (589 cases) | 579 pass; 10 more give the right verdicts but are policy sets that both this validator and the reference's reject (see below) |
| Macros (155) | 155 pass |
| Mixed Cedar + temporal (28) | 24 pass, 4 right verdicts on sets both validators reject |
| Documentation examples (59) | 59 pass |
| Provider-only (94) | 94 pass |
| Policies that must be rejected (262) | 262 rejected, 0 accepted |
| Cedar's integration corpus (7,467 policy sets, 59,736 requests) | all agree, on both the decision and which policies determined it |
| Validation of Cedar's corpus (7,467 policy sets) | same accept/reject as the reference validator on every set: 5,247 load, 2,220 are refused. Of the refused, Cedar itself rejects 1,502; the other 718 break a rule Dogwood adds to Cedar's (715 have a policy that is false for every request, 3 call a built-in with the wrong number of arguments) |
| Validator differential against the reference `dogwood validate` (9,095 policy sets, provider cases included) | 0 accept/reject disagreements |

No case produces a wrong verdict. Reproduce with:

    DOGWOOD_REPO=/path/to/dogwood npm run conformance
    DOGWOOD_REPO=/path/to/dogwood DOGWOOD_BIN=/path/to/dogwood/target/release/dogwood node test/validator-parity.ts

The second command needs the reference CLI built from that checkout. It runs
the reference validator and this one over every corpus above, over the
hand-written cases in `test/typecheck-cases.ts`, and prints every difference.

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
`providers.json`. Asynchronous ones need `engine.processAsync(event)`, which
appends events in call order and reaches the decisions of one partition key
one at a time (the Postgres engine's `process` waits for them as it is). A
provider that throws, times out or returns something other than its declared
type denies the request. [docs/providers.md](docs/providers.md) has the API,
the rules, the differences from the reference (which runs Rhai scripts), and
how the provider corpora are checked.

## Not supported

- **Policy templates** (`?principal`), and the formatter, LSP and CLI.
- **Two Cedar schema features.** The JSON schema format and `external`
  declarations are refused by name; write the schema in Cedar syntax.

## Deliberate differences from the reference

- **A policy that errors denies the request.** Cedar skips an erroring policy,
  which can silently drop a `forbid`. The type checker rules out type errors,
  but not every error a request can cause (an integer overflow, a missing
  entity). Set `onPolicyError: 'skip'` for Cedar's behaviour.
- **Validation always runs.** The reference lets you authorize against an
  unvalidated policy set; here the constructor refuses, and no option turns
  that off. 18 corpus cases are policy sets the reference's own validator
  rejects but its test harness replays anyway. The conformance run replays
  them the same way, through a path only the tests can reach, and reports
  them separately.
- **Diagnostics.** On every case compared, a policy set is refused exactly
  when the reference refuses it, but the text can differ: Cedar type errors
  are reported before temporal ones, and they follow Cedar's wording, not the
  reference's source spans. Only the first finding is reported.
- **Fail-closed reasons.** A decision fails closed for the reasons the
  reference gives, in its order (no principal or resource; an event that does
  not conform to the event schema, which is not recorded; a request that does
  not conform to the action schema, and supplied entities that do not conform
  to the Cedar schema, which are recorded). `test/reference-differential.ts`
  compares each with recorded reference output. Two texts differ: the sentence
  after `nonconforming decision event:` is this implementation's own, and an
  extension value is named by its type (`an ipaddr`) where the reference quotes
  its source text.
- **Cedar schemas.** Only the Cedar schema syntax is read (not the JSON
  format), and `external` declarations are refused by name.
- **Nesting.** The reference refuses a condition nested more than 32 levels
  deep. That limit is not applied here; expressions are bounded only for
  stack safety (128 levels in the type checker).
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

- By default history lives in memory, in one process (`MemoryStore`), and is
  gone after a restart: with an empty history a `permit` gated on the past
  denies, but a `forbid` gated on the past does not fire. Either replay your
  stored events through `process` before serving requests, or use the Postgres
  store.
- `dogwood-ts/postgres` keeps history in PostgreSQL, so replicas share one
  history and a restart loses nothing: each `process` call records the event
  and decides in one transaction, decisions on one partition key are
  serialized across processes, and the database stamps the events. You supply
  the `pg` pool (`pg` is an optional peer dependency; the core has none).
  Read [docs/stores.md](docs/stores.md) before deploying it: it needs
  PostgreSQL 14+, connections to the primary, bounded lock waits, and a
  periodic `prune()`; and it has not been through a real failover test.
- With the Postgres store, information providers are asked inside the
  transaction while the partition key is locked: a slow provider holds up
  every other decision on that key, in every process, for up to its time
  budget. Set `providers.timeoutMs` and `lockTimeoutMs` with that in mind.
- If a commit's outcome is unknown (the connection died with COMMIT in
  flight) the caller is told no and `commitUnknown`. A retry records the event
  a second time unless you pass the same `idempotencyKey` both times.
- A decision reads only its own partition key's events, but it still rescans
  that key's window on every request. Fine for thousands of events per key;
  not yet built for millions. Declare `max_horizon` in the event schema so old
  events are dropped.
- It has been tested against the corpora above and has had no independent
  security review.

## Build and test

    npm ci --ignore-scripts
    npm run typecheck        # the core alone, the Postgres entry with Node's types, src/ and test/, then scripts/
    npm test                 # every test/**/*.test.ts, with node --test
    npm run build            # compiled ESM and .d.ts files in dist/
    DOGWOOD_REPO=/path/to/dogwood npm run conformance
    npm run pack:check       # inspects, installs and exercises the npm tarball
    npm run lint:workflows   # CI security invariants, with their own tests

    # The Postgres store, against a throwaway local cluster (needs PostgreSQL 14+ binaries):
    export "$(scripts/pg-test-cluster.sh start | tail -1)"
    npm run test:postgres
    DOGWOOD_REPO=/path/to/dogwood node test/postgres/conformance-pg.ts
    scripts/pg-test-cluster.sh stop

The dev dependencies are `typescript`, `@types/node`, and `pg` with
`@types/pg` for the Postgres tests, pinned to exact versions. The package has
no runtime dependencies; `pg` is an optional peer dependency that only
`dogwood-ts/postgres` users need. `CONTRIBUTING.md` has the rules for changes, `docs/releasing.md` the
release procedure, and `docs/repo-settings.md` the GitHub settings the CI
design relies on.

## Attribution

Dogwood is by Amazon Web Services, Apache 2.0. This is an independent
implementation; see `NOTICE`.
