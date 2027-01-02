# dogwood-ts

A TypeScript implementation of [Dogwood](https://github.com/dogwood-policy/dogwood),
the policy language that extends [Cedar](https://www.cedarpolicy.com/) with
conditions over event history: "allow this payment only if someone approved it
in the last hour".

- **The reference decides.** Every verdict is compared with the reference
  implementation: no wrong verdict in any of its test corpora, or in Cedar's.
- **Fails closed.** What cannot be evaluated is denied, with a reason.
- **Fast on long histories.** With a million events behind it, a typical
  decision takes about 0.1 ms ([docs/performance.md](docs/performance.md)).
- **No runtime dependencies.** History is kept in memory, or in PostgreSQL when
  several processes share it.

It is not published to npm yet. [STATUS.md](STATUS.md) says what has been
verified and what has not.

## Install

    npm install @shelnutt2/dogwood-ts

Node 22 or later. The package is ES modules with type declarations and runs no
install scripts. Releases carry npm provenance; [SECURITY.md](SECURITY.md) says
how to verify it.

## Use

```ts
import { Engine, entity, type Event, type Value } from '@shelnutt2/dogwood-ts';

const schema = `
namespace App {
  entity Agent;
  entity Ledger;
  type Invoice = { invoice: String };
  action "Approve", "Pay" appliesTo { principal: [Agent], resource: [Ledger], context: { input: Invoice } };
}`;
const policies = `
permit (principal, action == App::Action::"Approve", resource);

// Pay an invoice only if it was approved in the last hour.
permit (principal, action == App::Action::"Pay", resource)
when temporal {
  formerly within 1h App::Action::"Approve"::response{ input.invoice: context.input.invoice }
};`;

const engine = new Engine({
  policies,
  schema,
  onRefused: (event, reason) => console.error('not in history:', reason),
});

// One event, as your gateway sees it. `ts` is in seconds.
const event = (ts: number, kind: string, action: string, invoice: string): Event => {
  const principal = { type: 'App::Agent', id: 'ann' }, resource = { type: 'App::Ledger', id: 'main' };
  const input: Value = { k: 'record', fields: new Map([['invoice', invoice]]) };
  return {
    ts, ns: 'App::Action', action, kind, principal, resource,
    context: new Map([['input', input]]),       // what policies read as `context`
    entities: new Map(),                        // attributes and parents of entities, if policies need them
    logged: new Map<string, Value>([            // what history keeps, as the event schema declares it
      ['input', input], ['callerPrincipal', entity(principal.type, principal.id)], ['callerResource', entity(resource.type, resource.id)],
      ['requestId', 'r1'], ['sessionId', 's1'],
    ]),
  };
};

const allowed = (e: Event) => engine.process(e).decision?.allowed === true;
console.log(allowed(event(100, 'request', 'Pay', 'i1')));   // false: nobody approved it
engine.process(event(110, 'response', 'Approve', 'i1'));    // a fact for later decisions
console.log(allowed(event(120, 'request', 'Pay', 'i1')));   // true
console.log(allowed(event(120, 'request', 'Pay', 'i2')));   // false: another invoice
console.log(allowed(event(3711, 'request', 'Pay', 'i1')));  // false: more than an hour ago
```

`process` records an event and, for a decision kind (`request` by default),
returns a verdict. Give it the `response` and `error` events too: they are the
history that later requests are judged against. Load errors (`DogwoodError`) are
thrown by the constructor; `process` never throws.

1. **Act only on `outcome.decision?.allowed === true`.** `decision.rules` holds
   the indexes of the policies that decided, and `decision.errors` says why a
   request was denied without one.
2. **Look at `outcome.recorded`.** An event that is malformed, out of order or
   over a limit is refused: `recorded` is false, `reason` says why, and
   `onRefused` is called. It is not in history.
3. **Stamp events yourself.** `ts` is in seconds and may not go backwards on a
   key. Never take it from the party being authorized.
4. **Declare `max_horizon`** in your event schema, so that old events can be
   dropped, and call `engine.prune(now)` on a timer.

[SECURITY.md](SECURITY.md#what-an-integrator-must-do) has the full list for a
deployment.

### Decision codes

`decision.code` is set when the engine itself, and not a policy, denied:

| Code | Meaning |
|---|---|
| `history-gap` | The key has lost a history event ([History gaps](#history-gaps)) |
| `step-budget` | The decision took more work than `stepBudget` allows |
| `hierarchy-budget` | Following the entity or action hierarchy took too many steps |
| `queue-full` | Too many decisions are waiting for providers |
| `unordered-history` | `previous` or `since` was reached on a key whose timestamps go backwards (only with `monotonicTime: false`) |
| `stale-replay` | A retry found a stored allow that may no longer be returned (Postgres) |

### History gaps

If a `response` or `error` event is refused, later decisions lack a fact, and a
`forbid` that depends on it would not fire. The engine therefore opens a *gap*
on the event's partition key and denies every decision on that key until the
lost event is too old to matter (`max_horizon`) or an operator calls
`engine.acknowledgeGap(key)`. Other keys are not affected. A refused request
opens no gap: it is already denied.

`onHistoryGap: 'report'` gives the reference's behavior, which is to report the
refusal and carry on. [docs/stores.md](docs/stores.md#history-gaps) says what
opens a gap, how it clears, what to alert on, and what gaps can cost.

### Limits

Each limit refuses the event that would pass it. None drops history to make
room.

| Option | Default | What it bounds |
|---|---|---|
| `historyLimit` | 100,000 | Events kept for one partition key |
| `maxEventBytes` | 4 MiB | One event |
| `maxWindowBytes` | 64 MiB | The events of one partition key |
| `new MemoryStore({ maxEvents, maxBytes })` | 1,000,000 and 512 MiB | The whole in-memory store |
| `stepBudget` | 500,000 | The work of one decision ([docs/incremental.md](docs/incremental.md#the-step-budget)) |
| `maxPendingPerKey`, `maxPending`, `maxPendingBytes` | 1,000, 10,000 and 256 MiB | `processAsync` decisions waiting for a provider, and the history they hold |

Sizes are an upper estimate of heap, not the length of the event as text: a
small request counts as about 2,400 bytes, so a key holds about 27,000 of them
by default. The defaults fit `node --max-old-space-size=1024`; raise the heap
together with the limits ([docs/stores.md](docs/stores.md#sizing-the-heap)).

Two bounds are fixed: a partition key is at most 4,096 characters, and a line
given to `parseTrace` at most 16,777,216.

## History stores

| | In memory (default) | PostgreSQL |
|---|---|---|
| Import | `@shelnutt2/dogwood-ts` | `@shelnutt2/dogwood-ts/postgres` |
| Shared by | one process | every process on the same tables |
| After a restart | empty | complete |

An empty history is not neutral: a `permit` that depends on the past denies, but
a `forbid` that depends on the past does not fire. With the in-memory store,
replay your stored events through `process` before serving requests.

`PostgresEngine` records the event and decides in one transaction, one decision
at a time for each key, and returns an allow only after a confirmed commit. It
needs PostgreSQL 14 or later and a `pg` pool that you supply. Read
[docs/stores.md](docs/stores.md#the-postgres-store) before deploying it.

## Information providers

Policies can call functions, such as `Risk::Score(context.input.document)`, that
you register in TypeScript and declare in the reference's `providers.json`
format. Use `engine.processAsync(event)` when they are asynchronous. A provider
that throws, times out or returns the wrong type denies the request.
[docs/providers.md](docs/providers.md) has the details.

## Not supported

- **Policy templates** (`?principal`), and the reference's formatter, language
  server and CLI.
- **The JSON schema format and `external` declarations.** Both are refused by
  name; write the schema in Cedar syntax.

## Deliberate differences from the reference

The reference is Dogwood at commit `51a1647`. Most of these deny where it would
allow. Where an event that the reference keeps is not in history here, the entry
says what follows.

### Decisions

- **A policy that errors denies the request.** Cedar skips an erroring policy,
  which can silently drop a `forbid`. `onPolicyError: 'skip'` gives Cedar's
  behavior for Cedar evaluation errors only: an engine limit, a provider
  failure and a history gap still deny.
- **A refused history event locks its key** until the gap clears
  ([History gaps](#history-gaps)). The reference reports it and carries on. Three
  cases of its corpora are allowed there and denied here by default
  (`test/fixtures/history-gap-differences.json`).
- **Time is per partition key, and never runs backwards on a key.** An event
  stamped earlier than the last one on its key is refused. The reference's live
  authorizer does the same with one clock for all keys; its `replay` does not
  check. Under `onHistoryGap: 'report'` such an event is simply missing, so a
  `forbid` that depends on it does not fire where `replay` would deny.
  `monotonicTime: false` turns the check and eviction off, for replaying
  recorded traces.
- **With `monotonicTime: false`, `previous` and `since` need a key's events in
  time order.** Where event schema pins give each key its own history and a
  key's timestamps have gone backwards (which only that option admits), a
  decision that reaches `previous` or `since` is denied with the code
  `unordered-history`. The reference's `replay` and its partitioned mode
  disagree about such a history, and its live authorizer refuses it.
  `formerly`, and an event schema without a pin on every kind, are decided as
  `replay` decides them.
- **A refused request is denied, and is not in history.** The reference records
  some requests that are refused here: one stamped behind its key's clock (in
  `replay`), and one with a timestamp beyond 2^53 - 1. A later policy that
  counts past attempts does not see them here.
- **Fail-closed reasons.** A decision fails closed for the reference's reasons,
  in its order, and three texts differ: the sentence after `nonconforming
  decision event:`; an extension value of the wrong type, which is named by its
  type (`an ipaddr`) and not by its source text; and entity data with text that
  is not a value of an extension type, where the error quotes the text instead
  of giving Cedar's account of it.

### Loading

- **Validation always runs.** The reference lets you authorize against an
  unvalidated policy set; here the constructor refuses it, and no option turns
  that off.
- **Diagnostics** carry no source position, and only the first finding is
  reported. When a set is wrong in two ways the two implementations can name
  different ones. [docs/validator-audit.md](docs/validator-audit.md) compares
  every diagnostic.
- **Cedar schemas.** Only the Cedar syntax is read, not the JSON format. An `external` declaration is refused whether or not there
  is a policy; the reference reports it once per policy, so it loads such a
  schema with none.
- **Nesting.** The reference's nesting limits apply, by the same measures: 32
  levels, and 64 in a Cedar schema. Two limits are this package's own. A schema
  type nested more than 200 levels through the common types it names is refused.
  And a policy set may take at most 1,000,000 steps down the entity and action
  hierarchies of its schema when it loads (`hierarchy-budget`): naming some 1,400
  groups of one chain, one scope each, is too many.

### Limits and formats

- **Limits.** The reference has no counterpart to `historyLimit`,
  `maxEventBytes` and `maxWindowBytes`, and bounds evaluation differently. Its
  own bounds on one event (100,000 values, 16 Mi characters, 128 levels of
  nesting) apply here too.
- **A partition key is at most 4,096 characters.** With the default event schema
  a principal whose type and id together are longer than about 4,070 ASCII
  characters, or about 680 others, cannot be authorized. A history event refused
  for this leaves no gap, because every request that could depend on it is
  refused by the same rule.
- **A trace line is at most 16,777,216 characters.** The reference has no bound.
- **Timestamps are exact to 2^53 - 1 seconds**, and an interval (`within`,
  `max_window`, `max_horizon`) may not be longer than that. Beyond it, an event
  or a policy set is refused. The reference goes to 2^63 - 1.

### Information providers

[docs/providers.md](docs/providers.md#differences-from-the-reference) lists 11
differences. The ones that matter most: providers are TypeScript functions and
not Rhai scripts, nothing is sandboxed, and a policy set that calls a provider
with no implementation does not load.

## Documentation

| | |
|---|---|
| [docs/stores.md](docs/stores.md) | History stores, gaps, limits, the Postgres store in operation, writing a store |
| [docs/providers.md](docs/providers.md) | Information providers |
| [docs/incremental.md](docs/incremental.md) | How a decision is evaluated, and the step budget |
| [docs/performance.md](docs/performance.md) | Measurements, and how to repeat them |
| [docs/testing.md](docs/testing.md) | How it is compared with the reference |
| [docs/validator-audit.md](docs/validator-audit.md) | Every load-time diagnostic, side by side |
| [docs/security-review.md](docs/security-review.md) | The security review: findings and residual risks |
| [STATUS.md](STATUS.md) | What is verified, and what is not |
| [SECURITY.md](SECURITY.md) | The security model, and reporting a vulnerability |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Building, testing and changing it |

## Attribution

Dogwood is by Amazon Web Services, Apache 2.0. This is an independent
implementation, neither affiliated with nor endorsed by Amazon Web Services; see
[NOTICE](NOTICE). Licensed under Apache 2.0.
