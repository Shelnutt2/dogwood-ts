# Information providers

An information provider is a function outside the policy language that a Cedar
condition can ask: `Risk::Score(context.input.document).score`. Dogwood's
reference implementation runs providers as Rhai scripts. dogwood-ts runs
TypeScript functions you register, declared by the same `providers.json`.

This page covers the API, the evaluation rules, what fails closed, where this
implementation differs from the reference, and how the provider corpora are
checked. The reference is Dogwood at commit `51a1647`.

## In a policy

```
permit (principal, action == App::Action::"Read", resource)
when guardrails {
    Risk::Score(context.input.document).above(decimal("0.5")) == false
};
```

- A provider call is any namespace-qualified call in a Cedar `when` / `unless`.
  `when guardrails { … }` is the same as `when { … }`.
- An argument is an attribute path rooted at `context`, `principal` or
  `resource`, a string, integer, bool or `decimal("…")` literal, or a set of
  those. Nothing else: arguments are read off the request before Cedar runs.
- Methods the declaration lists (`above` here) run in the provider. `.field`,
  `["key"]` and Cedar's own methods (`contains`, `greaterThan`, …) after the
  last declared method are ordinary Cedar over the result. A field or index
  before a declared method is an error.
- A provider call cannot appear in a `when temporal { … }` condition.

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

`paramType` is `string`, `integer` (or `long`), `bool` (or `boolean`),
`decimal`, `set` (with `items`), `record` (with `fields` and `required`), or
`entity` (with `entityType`, which must name an enum: one declared under
`entityTypes`, or for an argument an enum entity type of the policy schema).
An `implementation` member (the reference's Rhai script) is accepted and
ignored: nothing in a declarations file is ever executed.

A declared enum is visible to policies under its declared name
(`Risk::Level::"HIGH"`). As in the reference it is exported into the schema's
home namespace as `Home::Risk_Level`, and the name collisions the reference
rejects are rejected.

A `paramType` the reference does not know is typed `String` with a deprecation
warning there; the same happens here, and the warnings are in `engine.warnings`.
Where the type contains an enum it is an error, as in the reference.

## Implementations

```ts
import { Engine, decimal, type ProviderImplementation } from 'dogwood-ts';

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

### Signatures

```ts
type ProviderData = null | boolean | string | bigint | number | ProviderDecimal
                  | readonly ProviderData[] | { readonly [key: string]: ProviderData };
type ProviderDecimal = { readonly k: 'decimal'; readonly v: bigint };   // what decimal("0.25") returns; v = value × 10^4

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
  evaluation?: 'all' | 'reached';             // default 'all'; see below
  version?: string;                           // yours: see "Versions and replays"
}

interface Options { /* … */ providers?: ProviderOptions }
class Engine {
  process(ev: Event): Outcome;                // synchronous; unchanged
  processAsync(ev: Event): Promise<Outcome>;  // waits for asynchronous providers; never rejects
  readonly warnings: string[];
}
function decimal(text: string): ProviderDecimal;
```

### Versions and replays

The Postgres store replays a stored allow for a repeated idempotency key only
under the policies it was decided under: a hash of them is stored with every
decision (docs/stores.md, "Idempotent retry"). That hash covers the provider
declarations, the names of the providers that have an implementation, the
`evaluation` mode and `version`. It cannot cover what an implementation
*does*: a function has no identity the engine can hash, and neither has the
service or the table behind it. `version` is where the caller says so. Give
it a new value whenever a provider's code or the data it answers from changes
in a way that should not be papered over by a retry (`'risk-model-2024-07'`,
a build id, a data snapshot id), and a replay of an allow decided under the
old value is then a deny with `code: 'stale-replay'`. Without it, or between
two changes of it, a replay within `maxReplayAgeSeconds` (300 by default)
returns the stored allow whatever the provider would now say (security
review G-39). `version` changes nothing else: it is not passed to providers
and no decision reads it.

### Values across the boundary

| Declared `paramType` | Argument received / output expected |
|---|---|
| `string` | `string` |
| `integer`, `long` | `bigint`. An output may also be a safe-integer `number`. |
| `bool`, `boolean` | `boolean` |
| `decimal` | `decimal("0.25")`, i.e. `{ k: 'decimal', v: 2500n }` |
| `set` | an array |
| `record` | a plain object |
| `entity` (an enum) | the enum value's id, a `string` |

- `null` is "no value". An argument whose path is absent on this request
  arrives as `null` (an absent element of a set argument too). In an output
  record, a `null` attribute is an absent attribute.
- An entity that is not at a declared `entity` position (for example
  `principal` passed where a `string` is declared, which validation rejects)
  arrives as its uid text, `App::User::"alice"`, as in the reference.
- A datetime, duration or IP address argument fails the call. Validation
  rejects such a call site; this is what happens with validation off.
- Arguments are frozen. What an implementation returns is copied before use, so
  nothing it keeps a reference to can change a decision afterwards.

## Evaluation

**Every call runs for every decision, by default.** This is the reference's
rule and its specification's ("provider execution is unconditional"): for each
decision event, every provider call in the policy set is evaluated, whatever
policy it is in and whether or not that policy's scope or conditions would
reach it. Only then does Cedar decide. So:

- A provider must be a pure function of its arguments, and must answer for a
  request its policy has nothing to do with: any argument may be `null`.
- A provider that fails denies the request, even if no policy that matters
  reads it.

`evaluation: 'reached'` is the alternative: a call runs only if Cedar's
evaluation reaches it (a policy whose scope does not match is not evaluated,
and `&&`, `||` and `if` short-circuit as in Cedar), and a failure denies only
then. It asks fewer providers. It is a deliberate departure from the reference:
the two give the same verdicts whenever every provider answers with a value of
its declared type, and differ when one fails or returns the wrong type in a
place evaluation does not reach (the reference denies; `reached` does not).
All provider corpora pass in both modes.

**Within one decision a call is made once.** Calls with the same provider and
equal arguments share one invocation, and so do equal prefixes of a method
chain. The key is exact (no two different argument lists share a result).
**Nothing is kept between decisions**: the reference does not cache across
events, and neither does this.

**Arguments** are read off the request: `context.a.b` descends the request
context; `principal.a.b` and `resource.a.b` descend the attributes the request
supplies for that entity (`id` is an attribute like any other, not the entity's
id); bare `principal` or `resource` is the entity. A path that is not there is
`null`.

### `process` and `processAsync`

The evaluator is synchronous, and `process(event)` stays synchronous. It works
whenever every provider the decision asks answers synchronously. A provider
that returns a promise there is a failed provider: the request is denied with
``provider `X` is asynchronous, and `process` cannot wait for it; use
`processAsync` ``.

`processAsync(event)` appends the event once, then evaluates the decision
against the history as it stood at that moment. When evaluation needs a result
that is not in yet, it stops, waits for the pending calls (each against its own
time budget), and evaluates again with every result and every failure so far
kept. The decision is a pure function of history, event and those results, so
re-evaluating changes nothing except how far it gets; no provider is asked
twice. In the default mode all calls of a stage are started together and
awaited together, so a decision waits as long as its slowest chain, not the sum.
The decision is evaluated once more per round of waiting (one round per method
chain depth by default; up to one per call under `reached`).

The event is checked and appended before `processAsync` returns, as `process`
does it, so history has the order of the calls, whichever of the two made
them. What may wait is the verdict. Decisions of one partition key are reached
one at a time, in call order: while one waits for a provider, later
`processAsync` decisions on that key wait behind it, and their providers are
not asked until their turn. Different partition keys do not wait for each
other; with no pin shared by every event kind there is one key and so one
queue. The queue is bounded: at most `maxPendingPerKey` decisions (default
1,000) wait on one key and `maxPending` (default 10,000) in all, holding at
most `maxPendingBytes` of history (default 256 MiB), and a call beyond any of
these is recorded and denied at once with `code: 'queue-full'`. The
decisions waiting on a key share one copy of its window. A key with an open
history gap is denied before any provider is asked (README.md, "History
gaps").

`process` never waits. Called on a key with decisions outstanding, its event
is appended in call order like any other and decided at once, before theirs.
Each verdict is still the one for its event's place in history: a decision
sees the history that was there when its event was appended and nothing that
came later. [stores.md](stores.md#processasync-order-and-waiting) has the
details, and what changes with the Postgres store, where providers are asked
inside the transaction that records the event.

### Timeouts

Each call of `evaluate` or of a method has a time budget: the implementation's
`timeoutMs`, else `providers.timeoutMs`, else 5000 ms.

- An asynchronous call races a timer. When the timer wins, the call has failed
  (the request is denied), and `info.signal` is aborted so the implementation
  can stop. Its eventual answer is ignored.
- A synchronous call cannot be interrupted in JavaScript. It is timed, and if it
  took longer than its budget its answer is discarded and the call has failed.
  The budget therefore bounds which answers are used, not how long a
  synchronous provider can hold the thread: do not register a synchronous
  provider that can run long.

## What fails closed

A request is denied, with the reason in `decision.errors`, when a provider call
the decision asks (all of them by default):

| What happened | Reason |
|---|---|
| The implementation threw, or its promise rejected | ``provider `X` failed: <its message>`` |
| It ran out of time | ``provider `X` timed out (the limit is N ms)`` |
| It returned a promise inside `process` | ``provider `X` is asynchronous, and `process` cannot wait for it; use `processAsync` `` |
| It returned something that is not provider data (a non-integer number, a class instance, a function, `undefined` in a set) | ``provider `X` returned an unsupported value type (…)`` |
| It returned too much: a string over 65,536 characters, a set or record over 4,096 entries, nesting over 32 deep, an integer or decimal out of range | ``provider `X` returned …`` |
| The output is not of its declared type: wrong kind, a missing required attribute, an attribute the declared record does not have | ``nonconforming provider output: the output of `X` …`` (the reference's wording) |
| An id that is not a value of the declared enum | ``provider `X`.path: `ID` is not a member of `Ns::Enum` `` (the reference's wording) |
| An argument has a type a provider cannot receive | ``provider `X`: an argument is a datetime, which a provider cannot receive`` |

For a method the reason names it: ``provider `X`: method `m` failed: …``. A
reason over 2,000 characters is cut there, and its length given: an
implementation may quote an argument, which can be as long as an event.

These deny whatever `onPolicyError` is set to, under both `evaluation`
settings: `'skip'` applies to ordinary Cedar evaluation errors, never to a
provider. That holds for a provider that fails in a way an ordinary error
does not: one that throws a value with no prototype, returns an object whose
`then` getter throws, or returns a Proxy whose traps throw. (Under
`evaluation: 'reached'` with `'skip'`, those three used to be skipped along
with the `forbid` that asked.)

An intermediate value of a method chain is checked only for enum membership
before the next method receives it, as in the reference; the final value is
checked against its declared type in full.

## What is rejected at load

`new Engine(...)` throws, so nothing is served, when:

- `providers.json` does not parse or fails one of the reference's declaration
  checks (unknown `paramType` where an enum is involved, `entity` without
  `entityType`, an enum with no values or a repeated value, an entity type
  outside the file's provider namespaces, a reserved or invalid name, exported
  names that collide, and so on);
- a policy calls a provider that is not declared, or a method that is not
  declared, or with the wrong number of arguments, or with a literal of the
  wrong type;
- an argument path is not present in the context (or on the principal or
  resource) of every action the policy applies to, or its schema type is not
  the declared argument type;
- a method's declared input type is not the output type of the stage before it;
- the provider's declared output is used in a way its type does not allow
  (`.score > 1` on a decimal, an attribute the output type does not declare,
  an enum compared with a string, an enum literal that is not one of its values);
- a provider argument is not one of the allowed forms, or a field is read
  before a declared method;
- **a provider or method the policies call has no registered implementation**,
  or an implementation is registered for a provider or method that is not
  declared.

The first six are the reference validator's checks, and the messages are its
messages (`node test/provider-rejects.ts <dogwood checkout>` prints them side
by side for the 50 provider must-reject cases of the corpus, and
`npm run conformance` fails if one differs). The last is this
implementation's own: see the differences below.

Validation cannot be switched off through the package's interface. The test
harness can load a set without the type checks (as the reference's corpus
harness replays some cases); even then the declaration checks, the
argument-form checks and the requirement that every call has an implementation
still apply.

A provider call is typed by the Cedar type checker (`src/typecheck.ts`), which
gives the call its declared output type (`src/provider-typecheck.ts`): the
value is checked wherever it flows, as the reference checks the attribute it
lowers the call to, including an unguarded read of an optional attribute of a
record output. `src/provider-validate.ts` checks what is specific to
providers: the declarations, and each call's arguments against them.

## Differences from the reference

1. **TypeScript functions, not Rhai scripts.** The `implementation` member of
   `providers.json` is ignored. There is no sandbox: an implementation is your
   code, running in your process with your process's rights. The reference's
   script limits (operations, call depth) have no counterpart; the time budget
   and the output size bounds stand in for them.
2. **A call with no implementation does not load.** The reference accepts
   declarations without an `implementation` and fails each decision at run
   time. Here that is an error at `new Engine(...)`, with validation on or off.
3. **`evaluation: 'reached'`** exists (see above). The default is the
   reference's behaviour.
4. **An absent argument path is absent.** When `context.a.b` is not there, the
   reference falls back to a top-level context attribute named `b` if there is
   one, and (by its source) drops repeated leading `context` segments. Its
   specification does neither, and neither does this: the fallback hands a
   provider a different value from the one the policy names. The fallback was
   confirmed with the reference CLI: with context
   `{ input: { note?: String }, note: String }` and `input.note` missing,
   `P::F(context.input.note)` receives the top-level `note` there and `null`
   here. No corpus case depends on it either way. **This one changes verdicts
   and awaits the owner's decision.** It is one internal switch,
   `REFERENCE_CONTEXT_FALLBACK` in `src/providers.ts` (not a public option):
   set to `true` it reproduces the reference, and the recorded case
   `absent_context_path_with_same_named_top_level_attribute` in
   `test/provider-differential.ts` then matches the reference's output.
   `test/providers.test.ts` exercises both positions.
5. **`decimal("…")` with text Cedar does not accept, as a provider argument, is
   rejected at load.** The reference passes the text to the script as a string
   (or as a wider decimal), and its specification says the argument is absent.
6. **Sharing within a decision.** The reference evaluates each call site
   separately; here equal calls share one invocation. The contract requires
   providers to be pure, so the results are the same.
7. **Decimals** cross the boundary as Cedar decimals (at most four fractional
   digits). A Rhai script can return a decimal with more digits, which the
   reference then reports as a nonconforming output; a TypeScript provider
   cannot construct one.
8. **Duplicate keys** anywhere in `providers.json` are rejected. The reference
   rejects duplicate fields of its own structures and duplicate `entityTypes`
   entries.
9. **Messages.** Declaration-shape errors are worded like the reference's but
   carry no line and column. Where the reference reports a Cedar type error for
   a provider value, the message here is the same text with the provider named
   in front and no policy id. A script's own error text (Rhai's) has no
   counterpart: the reason carries what the TypeScript implementation threw.
10. **Size bounds** on outputs are counted in UTF-16 code units and entries;
    the reference's are Rhai's (bytes, and elements per array or map), and
    apply inside the script to its arguments too. Here arguments are not
    bounded: they are the request's own values, passed as they are.
11. **Objects are written as objects.** The reference reads each structure of
    `providers.json` (the document, a provider, a method, a type, an entity
    type, an `implementation`) with serde's derived reader, which also takes
    the structure written as an array of its members in the order the Rust
    source declares them (`[{…providers…}]` for the document). That form is an
    accident of the derive and depends on field order in the reference's
    source; the guide and the corpora only write objects. Here an array in
    place of an object is rejected (`invalid type: sequence`).
12. **Nesting.** Values of `providers.json` that are read may nest 127 deep,
    as in the reference (serde_json's limit), and a member nothing reads may
    nest to any depth. Declarations passed as a JavaScript object instead of
    text are limited to 127 levels whether read or not, since an object can
    contain itself.

## How the provider corpora are checked

The corpora ship their providers as Rhai scripts: 94 provider-only cases, 10 of
the mixed cases, 14 documentation examples (144 script files plus the examples'
inline scripts), and 49 must-reject cases with a `providers.json`.

**Decision: interpret, do not port.** `test/rhai.ts` is an interpreter for the
subset of Rhai those scripts use, and `test/rhai-providers.ts` wraps each
script as a `ProviderImplementation`. They are part of the test harness, not of
the package. The scripts run unmodified from the reference checkout, through
the public provider interface, so there are no hand-ported copies to drift and
every corpus case exercises the same code path a real provider would.

The interpreter reads a script as data and walks its tree. A script can reach
nothing but its own values and the three host functions the reference
registers (`regex_is_match`, `regex_find`, `regex_count`): no I/O, no host
objects, and no script text is ever compiled as JavaScript.

It is strict in one direction. Anything it does not implement exactly raises
`RhaiUnsupported`, and a case in which that happened is reported by name as
"not loaded" (which fails the run), whatever its verdicts were. That covers:

- syntax outside the subset (`while`, `loop`, `switch`, `throw`, closures,
  floats, `/`, `%`, ranges, string indexing, character literals, …);
- any function other than `type_of`, `parse_decimal`, `to_lower` (ASCII),
  `len`, `contains`, `keys`, `values`, `push` and the regex functions,
  including `http_get` (off by default in the reference; no corpus case uses it);
- regex syntax that means something different in Rust's `regex` crate and in
  JavaScript (`\d`, `\w`, `\b`, Unicode and POSIX classes, flags other than a
  leading `(?i)`, named groups, look-around, back-references), nested
  repetition, and a pattern that could be slow on the given text;
- a script that gets within sight of the reference's sandbox limits. The
  interpreter does not count operations as Rhai does, so it does not decide
  those cases: it stops at a tenth of the operation limit, half the call depth
  and a quarter of the size limits, and reports the case instead;
- a decimal with no or more than four fractional digits leaving a script (no
  TypeScript counterpart, difference 7).

A script error (an index out of bounds, an unknown function on a value, integer
overflow) is `RhaiError`: the provider fails and the request is denied, as
under the reference. The conformance run lists every case in which one
occurred, so a deny caused by an error the reference would not have had cannot
pass unseen. At the pinned commit there are none.

### What the run shows

`DOGWOOD_REPO=… npm run conformance` at the pinned commit:

- provider-only 94 of 94, mixed 24 of 28 (the other 4 are refused by
  validation for reasons unrelated to providers), examples 59 of 59, 0 wrong
  verdicts, 0 not loaded. Every expected verdict at every time point matches,
  and where an expected output lists a decision's errors, ours match too.
- 533 script calls run in the interpreter; none raises an error; none leaves
  the subset.
- Provider-only cases are validated first, as the reference's own harness does.
  The four it marks `skip_validation.txt` are replayed without validation, as
  there, and listed with what validation said here. Three are rejected for the
  stated reason. `5008_optional_and_sibling_refs_in_context_ref` is not
  rejected here: the reference refuses it for an unguarded optional-attribute
  read in plain Cedar, which needs the Cedar type checker.
- The must-reject cases are loaded with placeholder implementations, so a
  missing implementation is never what rejects them.
  `node test/provider-rejects.ts <checkout>` shows all 50 provider-related
  ones rejected with the reference's diagnostic (`expected_error.txt`).
- `DOGWOOD_PROVIDER_EVALUATION=reached` replays the same corpora lazily, with
  the same results.

### What it does not show

- **The interpreter is not Rhai.** It was written from Rhai's documentation
  and the reference's host API for the 76 distinct scripts of this corpus. If
  it computed a different value from Rhai for some script, that would show only
  if it changed a verdict. The strictness above narrows this to the constructs
  it does implement; it does not remove it.
- **The corpus does not pin everything.** Mutating the engine shows which
  behaviours a corpus failure would catch: inverting a regex result or dropping
  the enum membership check fails cases, but treating an absent argument as an
  empty string, or accepting a wrong-typed or over-wide output record, fails
  none. Those are covered by `test/provider-differential.ts` instead: 10 cases
  of this repository's own (output type checks, enums, sets, scalars, argument
  forms, entity arguments, method chains, unconditional evaluation, and the
  one deliberate verdict difference, held to both sides), whose
  output from the reference CLI (`dogwood 1.3.0` at the pin) is recorded in
  `test/fixtures/provider-reference.json` and compared line by line, verdicts,
  determining rules and error messages, on every `npm test`. Re-record with
  `node test/provider-differential.ts --record <reference binary>`.
- **Script error text is not compared**, only that the call failed and whose
  it was (difference 9).
- **The sandbox limits of the reference are not exercised**, and neither are
  its `net` feature or cross-implementation timing.
- **Real providers are not Rhai.** The corpus shows that the engine treats a
  provider's answers as the reference does. It says nothing about a given
  TypeScript implementation.
