# Information providers

An information provider is a function outside the policy language that a Cedar
condition can ask: `Risk::Score(context.input.document).score`. You declare it
in the reference implementation's `providers.json` format and implement it as a
TypeScript function that you register with the engine.

- [In a policy](#in-a-policy)
- [Declarations](#declarations)
- [Implementations](#implementations)
  - [Signatures](#signatures)
  - [Values across the boundary](#values-across-the-boundary)
  - [Versions and replays](#versions-and-replays)
- [Evaluation](#evaluation)
  - [Arguments](#arguments)
  - [`process` and `processAsync`](#process-and-processasync)
  - [Timeouts](#timeouts)
- [What fails closed](#what-fails-closed)
- [What is rejected at load](#what-is-rejected-at-load)
- [Differences from the reference](#differences-from-the-reference)

## In a policy

```
permit (principal, action == App::Action::"Read", resource)
when guardrails {
    Risk::Score(context.input.document).above(decimal("0.5")) == false
};
```

- A provider call is any namespace-qualified call in a Cedar `when` or `unless`.
  `when guardrails { ... }` is the same as `when { ... }`.
- An argument is an attribute path rooted at `context`, `principal` or
  `resource`, a string, integer, bool or `decimal("...")` literal, or a set of
  those. Nothing else is allowed, because arguments are read off the request
  before Cedar runs.
- Methods the declaration lists (`above` here) run in the provider. After the
  last declared method, `.field`, `["key"]` and Cedar's own methods (`contains`,
  `greaterThan`, ...) are ordinary Cedar over the result. A field or index before
  a declared method is an error.
- A provider call cannot appear in a `when temporal { ... }` condition.

## Declarations

`providers.declarations` takes the reference's `providers.json`, as JSON text or
as a plain object:

```json
{
  "entityTypes": { "Risk::Level": { "enum": ["LOW", "HIGH"] } },
  "availableProviders": {
    "Risk::Score": {
      "argumentTypes": [{ "paramType": "string" }],
      "outputType": {
        "paramType": "record",
        "fields": { "score": { "paramType": "decimal" }, "note": { "paramType": "string" } },
        "required": ["score"]
      },
      "availableMethods": {
        "above": { "argumentTypes": [{ "paramType": "decimal" }], "outputType": { "paramType": "bool" } },
        "level": { "argumentTypes": [], "outputType": { "paramType": "entity", "entityType": "Risk::Level" } }
      }
    }
  }
}
```

| `paramType` | Also needs |
|---|---|
| `string`, `integer` or `long`, `bool` or `boolean`, `decimal` | nothing |
| `set` | `items` |
| `record` | `fields`, and `required` for those that are always there |
| `entity` | `entityType`, which must name an enum: one declared under `entityTypes` or, for an argument, an enum entity type of the policy schema |

- An `implementation` member (the reference's Rhai script) is accepted and
  ignored. Nothing in a declarations file is ever executed.
- Policies see a declared enum under its declared name (`Risk::Level::"HIGH"`).
  As in the reference it is also exported into the schema's home namespace as
  `Home::Risk_Level`, and names that collide there are rejected.
- A `paramType` the reference does not know is typed `String` with a deprecation
  warning, which is in `engine.warnings` (on `Engine`; `PostgresEngine` does not
  expose warnings). Where the type contains an enum it is an error.

## Implementations

```ts
import { Engine, decimal, type ProviderImplementation } from '@shelnutt2/dogwood-ts';

const score: ProviderImplementation = {
  // args are the call's arguments, in order; info carries the AbortSignal and time budget.
  evaluate: async ([text], info) => {
    if (text === null) return { score: decimal('1.0') };          // absent argument: answer safely
    const res = await fetch(SCORER, { method: 'POST', body: String(text), signal: info.signal });
    if (!res.ok) throw new Error(`scorer answered ${res.status}`); // a throw denies the request
    return { score: decimal((await res.json()).score) };
  },
  // One function per declared method the policies call: the previous stage's value, then its arguments.
  methods: {
    above: (input, [threshold]) => (input as { score: { v: bigint } }).score.v > (threshold as { v: bigint }).v,
    level: (input) => ((input as { score: { v: bigint } }).score.v > 5000n ? 'HIGH' : 'LOW'),
  },
  timeoutMs: 800,
};

const engine = new Engine({
  policies, schema, eventSchema,
  providers: { declarations, implementations: { 'Risk::Score': score }, timeoutMs: 2000 },
});

const outcome = await engine.processAsync(event);
```

An implementation is your code, running in your process with your process's
rights. There is no sandbox.

### Signatures

```ts
type ProviderData = null | boolean | string | bigint | number | ProviderDecimal
                  | readonly ProviderData[] | { readonly [key: string]: ProviderData };
type ProviderDecimal = { readonly k: 'decimal'; readonly v: bigint };   // decimal("0.25"); v = value × 10^4

interface ProviderCallInfo { provider: string; method?: string; signal: AbortSignal; timeoutMs: number }
type ProviderFunction = (args: readonly ProviderData[], info: ProviderCallInfo) => ProviderData | Promise<ProviderData>;
type ProviderMethod   = (input: ProviderData, args: readonly ProviderData[], info: ProviderCallInfo) => ProviderData | Promise<ProviderData>;

interface ProviderImplementation {
  evaluate: ProviderFunction;
  methods?: Record<string, ProviderMethod>;
  timeoutMs?: number;                         // per call; overrides ProviderOptions.timeoutMs
}
interface ProviderOptions {
  declarations: string | object;              // providers.json
  implementations?: Record<string, ProviderImplementation | ProviderFunction>;
  timeoutMs?: number;                         // per call; default 5000
  evaluation?: 'all' | 'reached';             // default 'all'
  version?: string;                           // yours; see "Versions and replays"
}
function decimal(text: string): ProviderDecimal;
```

### Values across the boundary

| Declared `paramType` | Argument received, output expected |
|---|---|
| `string` | `string` |
| `integer`, `long` | `bigint`. An output may also be a safe-integer `number`. |
| `bool`, `boolean` | `boolean` |
| `decimal` | `decimal("0.25")`, which is `{ k: 'decimal', v: 2500n }` |
| `set` | an array |
| `record` | a plain object |
| `entity` (an enum) | the enum value's id, a `string` |

- `null` is "no value". An argument that is absent on this request arrives as
  `null`, and so does an absent element of a set argument. In an output record, a
  `null` attribute is an absent attribute.
- Arguments are frozen. What an implementation returns is copied before use, so
  nothing it keeps a reference to can change a decision afterwards.

### Versions and replays

The Postgres store repeats a stored allow for a repeated
[idempotency key](stores.md#idempotent-retries) only under the configuration it
was decided under. For providers that means the declarations, the names
implemented, `evaluation`, `timeoutMs` and `version`.

The engine cannot tell what an implementation *does*, or what the service behind
it holds. `version` is where you say so. Give it a new value (a model name, a
build id, a data snapshot id) whenever a provider's code or data changes in a way
a retry should not paper over. A replay of an allow decided under the old value is
then a deny with `code: 'stale-replay'`. Without a new `version`, a replay within
`maxReplayAgeSeconds` (300 by default) returns the stored allow whatever the
provider would now say.

`version` changes nothing else: it is not passed to providers and no decision
reads it.

## Evaluation

**By default every call runs for every decision.** This is the reference's rule.
For each decision, every provider call in the policy set is evaluated, whether or
not its policy's scope or conditions would reach it, and only then does Cedar
decide. So:

- A provider must be a pure function of its arguments, and must answer for a
  request its policy has nothing to do with. Any argument may be `null`.
- A provider that fails denies the request, even if no policy that matters reads
  it.

**`evaluation: 'reached'`** asks fewer providers: a call runs only if Cedar's
evaluation reaches it (a policy whose scope does not match is not evaluated, and
`&&`, `||` and `if` short-circuit), and a failure denies only then. The verdicts
are the same whenever every provider answers with a value of its declared type.
They differ when one fails, or returns the wrong type, in a place evaluation does
not reach.

**Within one decision a call is made once.** Calls of the same provider with equal
arguments share one invocation, and so do equal prefixes of a method chain.
Nothing is kept between decisions.

A key with an open [history gap](stores.md#history-gaps) is denied before any
provider is asked.

### Arguments

- `context.a.b` descends the request context. **If that path does not resolve, the
  top-level context attribute named like the path's last segment is used
  instead**: when `context.input.note` is missing, the provider receives
  `context.note` if there is one. This is what the reference implementation does.
  If both can occur in your schema and mean different things, give them different
  names.
- `principal.a.b` and `resource.a.b` descend the attributes the request supplies
  for that entity. `id` is an attribute like any other, not the entity's id.
- Bare `principal` or `resource` is the entity.
- What is still not there is `null`.

### `process` and `processAsync`

`process(event)` is synchronous. It works when every provider the decision asks
answers synchronously. A provider that returns a promise there has failed, and the
request is denied.

`processAsync(event)` waits. It appends the event once, then evaluates against the
history as it stood at that moment. When evaluation needs a result that is not in
yet, it waits for the pending calls and evaluates again with every result and
failure so far; no provider is asked twice. By default all calls of one stage are
started and awaited together, so a decision waits as long as its slowest method
chain, not the sum. It evaluates once more per round of waiting: one round per
depth of method chain by default, up to one per call under `'reached'`.

Decisions of one partition key are reached one at a time, in call order, in a
bounded queue. [stores.md](stores.md#processasync-order-and-waiting) has the order
and the bounds. `PostgresEngine.process` waits for providers itself, and asks them
[inside the transaction](stores.md#providers-hold-the-key) that records the event.

### Timeouts

Each call of `evaluate` or of a method has a time budget: the implementation's
`timeoutMs`, else `providers.timeoutMs`, else 5000 ms.

- **An asynchronous call** races a timer. When the timer wins, the call has failed
  and `info.signal` is aborted so that the implementation can stop. A later answer
  is ignored.
- **A synchronous call** cannot be interrupted in JavaScript. If it took longer
  than its budget, its answer is discarded and the call has failed. The budget
  bounds which answers are used, not how long the thread is held, so do not
  register a synchronous provider that can run long.

## What fails closed

A request is denied, with the reason in `decision.errors`, when a provider call
the decision asks fails:

| What happened | Reason |
|---|---|
| The implementation threw, or its promise rejected | ``provider `X` failed: <its message>`` |
| It ran out of time | ``provider `X` timed out (the limit is N ms)`` |
| It returned a promise inside `process` | ``provider `X` is asynchronous, and `process` cannot wait for it; use `processAsync` `` |
| It returned something that is not provider data (a non-integer number, a class instance, a function, `undefined` in a set) | ``provider `X` returned an unsupported value type (...)`` |
| It returned too much: a string over 65,536 characters, a set or record over 4,096 entries, nesting over 32 deep, an integer or decimal out of range | ``provider `X` returned ...`` |
| The output is not of its declared type: wrong kind, a missing required attribute, an attribute the declared record does not have | ``nonconforming provider output: the output of `X` ...`` |
| An id that is not a value of the declared enum | ``provider `X`.path: `ID` is not a member of `Ns::Enum` `` |
| An argument has a type a provider cannot receive (a datetime, duration or IP address) | ``provider `X`: an argument is a datetime, which a provider cannot receive`` |

For a method the reason names it: ``provider `X`: method `m` failed: ...``. A
reason over 2,000 characters is cut there and its length given.

These deny whatever `onPolicyError` is set to, under both `evaluation` settings.
`'skip'` applies to ordinary Cedar evaluation errors and never to a provider.

An intermediate value of a method chain is checked only for enum membership before
the next method receives it, as in the reference. The final value is checked in
full.

## What is rejected at load

`new Engine(...)` throws when:

- `providers.json` does not parse or fails one of the reference's declaration
  checks: an unknown `paramType` where an enum is involved, `entity` without
  `entityType`, an enum with no values or a repeated value, an entity type outside
  the file's provider namespaces, a reserved or invalid name, exported names that
  collide, and so on;
- a policy calls a provider or method that is not declared, or with the wrong
  number of arguments, or with a literal of the wrong type;
- an argument path is not in the context (or on the principal or resource) of
  every action the policy applies to, or its schema type is not the declared one;
- a method's declared input type is not the output type of the stage before it;
- the output is used in a way its declared type does not allow: `.score > 1` on a
  decimal, an undeclared attribute, an unguarded read of an optional one, an enum
  compared with a string, an enum literal that is not one of its values;
- an argument is not one of the allowed forms, or a field is read before a
  declared method;
- a provider or method the policies call has no registered implementation, or an
  implementation is registered for one that is not declared.

All but the last are the reference validator's checks, with its messages.

## Differences from the reference

The reference is Dogwood at commit `51a1647`.

1. **TypeScript functions, not Rhai scripts.** The `implementation` member of
   `providers.json` is ignored and there is no sandbox. The time budget and the
   output size bounds stand in for the reference's script limits.
2. **A call with no implementation does not load.** The reference accepts
   declarations without an `implementation` and fails each decision at run time.
3. **`evaluation: 'reached'`** exists. The default is the reference's behavior.
4. **`decimal("...")` with text Cedar does not accept, as a provider argument, is
   rejected at load.** The reference passes the text to the script as a string, or
   as a wider decimal.
5. **Equal calls within a decision share one invocation.** The reference evaluates
   each call site separately. Providers are required to be pure, so the results are
   the same.
6. **Decimals** have at most four fractional digits. A Rhai script can return one
   with more, which the reference then reports as a nonconforming output. A
   TypeScript provider cannot construct one.
7. **Duplicate keys** anywhere in `providers.json` are rejected. The reference
   rejects duplicate fields of its own structures and duplicate `entityTypes`
   entries.
8. **Messages.** Declaration errors are worded like the reference's but carry no
   line and column. Where the reference reports a Cedar type error for a provider
   value, the message here is the same text with the provider named in front and no
   policy id. A failed call's reason carries what the TypeScript implementation
   threw.
9. **Size bounds** on outputs are counted in UTF-16 code units and entries. The
   reference's are Rhai's (bytes, and elements per array or map) and apply to a
   script's arguments too. Here arguments are not bounded beyond the limits on the
   event they come from.
10. **Objects must be written as objects.** The reference also reads each structure
    of `providers.json` written as an array of its members in a fixed order. Here
    that is rejected (`invalid type: sequence`).
11. **Nesting.** Values of `providers.json` that are read may nest 127 deep, as in
    the reference, and a member nothing reads may nest to any depth. Declarations
    passed as a JavaScript object are limited to 127 levels whether read or not.

[testing.md](testing.md#information-providers) describes how providers are compared
with the reference, and what that comparison does not show.
