# dogwood-ts

A TypeScript implementation of [Dogwood](https://github.com/dogwood-policy/dogwood),
the policy language that extends Cedar with conditions over event history
("allow this payment only if someone else approved it in the last hour").

No runtime dependencies. About 2,300 lines. Runs TypeScript directly on Node 22.18+.

## Status

Measured against Dogwood's own test corpora at commit `51a1647`:

| Corpus | Result |
|---|---|
| Temporal (589 cases) | 579 pass; 10 more give the right verdicts but are policies this engine's validator refuses to load (see below) |
| Macros (155) | 155 pass |
| Mixed Cedar + temporal (28) | 14 pass, 4 right-but-refused, 10 need information providers |
| Documentation examples (59) | 45 pass, 14 need information providers |
| Provider-only (94) | 1 pass, 93 need information providers |
| Policies that must be rejected (262) | 259 rejected, 3 accepted |
| Cedar's integration corpus (7,467 policy sets, 59,736 requests) | all agree, on both the decision and which policies determined it |

No case produces a wrong verdict. Reproduce with:

    DOGWOOD_REPO=/path/to/dogwood npm run conformance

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

## Not supported

- **Information providers** (`Ns::Fn(...)` calls, `guardrails` that call them).
  The reference runs them as Rhai scripts. Policies that use them fail to load.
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

## Attribution

Dogwood is by Amazon Web Services, Apache 2.0. This is an independent
implementation; see `NOTICE`.
