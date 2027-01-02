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
| Provider-only (94) | 90 pass, 4 right verdicts on sets both validators reject |
| Policies that must be rejected (262) | 262 rejected, 0 accepted |
| Cedar's integration corpus (7,467 policy sets, 59,736 requests) | all agree, on both the decision and which policies determined it |
| Validation of Cedar's corpus (7,467 policy sets) | same accept/reject as the reference validator on every set: 5,247 load, 2,220 are refused. Of the refused, Cedar itself rejects 1,502; the other 718 break a rule Dogwood adds to Cedar's (715 have a policy that is false for every request, 3 call a built-in with the wrong number of arguments) |
| Validator differential against the reference `dogwood validate` (12,890 policy sets, provider cases included) | 0 accept/reject disagreements |
| Generated differential against the reference `dogwood replay` (5,000 generated schemas, policy sets and traces at seed 1) | 3,692 load in both and 1,308 are refused by both; 51,037 decisions, every one the reference's verdict with its determining policies |

No case produces a wrong verdict. Reproduce with:

    DOGWOOD_REPO=/path/to/dogwood npm run conformance
    DOGWOOD_REPO=/path/to/dogwood DOGWOOD_BIN=/path/to/dogwood/target/release/dogwood node test/validator-parity.ts
    DOGWOOD_REPO=/path/to/dogwood DOGWOOD_BIN=/path/to/dogwood/target/release/dogwood npm run differential -- --seed 1 --cases 5000 --mode gen

The second and third commands need the reference CLI built from that checkout.
The second runs the reference validator and this one over every corpus above,
over the hand-written cases in `test/typecheck-cases.ts`, and prints every
difference. The third generates cases from a seed and compares every verdict;
[docs/testing.md](docs/testing.md) describes it, the property tests and the
parser fuzzer (`npm run fuzz`).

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

const engine = new Engine({
  policies, schema, eventSchema,                         // throws if anything is invalid
  onRefused: (event, reason, outcome) => alert(reason),  // every event that did not enter history
});

const outcome = engine.process(event);       // events in the order you observe them
if (!outcome.recorded) log(outcome.reason);  // the event is NOT in history; see below
if (outcome.decision?.allowed === true) runTheTool();
```

`process` records the event and, for decision kinds (`request` by default),
returns a verdict. Feed it the `response` and `error` events too: they are the
history later requests are judged against. `test/engine.test.ts` has a worked
example (separation of duty plus an hourly spending cap).

**Check `recorded`.** `process` does not throw for an event it refuses; it
returns `recorded: false` with a `reason`, and calls `onRefused` if you gave
one. What that means depends on the kind of event:

- A refused **request** is denied (`decision.allowed` is false). It is also
  not in history: a later policy that counts or forbids on past attempts does
  not see this one.
- A refused **response** or **error** has no decision to deny. It is a fact
  that later decisions will not see, so a `forbid` that depends on it would
  not fire. By default the engine therefore opens a **history gap** on the
  event's partition key (`outcome.gap`) and denies every decision on that key,
  with `decision.code === 'history-gap'`, until the gap can no longer matter
  or you acknowledge it. See [History gaps](#history-gaps).

An event is refused when it is not well-formed data, does not conform to the
event schema, is stamped earlier than the last event of its partition key, or
would exceed a limit (below), when its partition key would be longer than
4,096 characters, and when the store fails.

### History gaps

`onHistoryGap: 'deny'` is the default. Every refused event that may have been
a fact opens a gap, whatever it was refused for: all but those whose kind is
known to be a decision kind. An event of an unknown kind, or whose kind
cannot be read, counts as one. The gap is on the partition key the event can
be attributed to, which means exactly this:

- **With partition pins** (the default event schema has them): every pinned
  field can be read, and equals the side of the request it mirrors, which can
  be read too. The gap is on the key those fields name. Nothing else about
  the event matters: its namespace, action or resource may be missing,
  undeclared or unreadable.
- **With no partition pins**, all history is one key (`[]`), so there is
  nothing to attribute: every refused event opens the gap on that key unless
  it is known to be a decision event. That includes an event that could not
  be read at all (not a plain object, an accessor, an `action` that is not a
  string), one of an undeclared kind or action, and a malformed one.

While the gap is open:

- every decision on that key is denied without evaluating a policy or asking
  a provider: `allowed: false`, `rules: []`, `code: 'history-gap'`, and an
  error that names the cause, when the gap opened and when it clears. The
  denied request is still recorded, as any denied request is;
- other partition keys are not affected;
- `onPolicyError: 'skip'` does not skip it.

A gap clears by itself once the lost event could no longer be inside any
policy's window: when the key's clock reaches the gap's time plus
`max_horizon` plus one second (`gap.clearsAt`; at exactly gap time plus
`max_horizon` an event is still inside a window, and the key is still
denied). Without `max_horizon` in the event schema a gap never clears by
itself. The other way out is yours:

```ts
engine.gaps();                            // every open gap: { key, cause, at?, clearsAt?, count, storeWide? }
engine.gap(engine.keyOf(event));          // the gap that bears on one key, or null
engine.acknowledgeGap(key);               // clears it and returns what was cleared, or null
engine.acknowledgeGap(key, gap);          // only if it is still the gap you looked at: nothing lost on the key since
engine.acknowledgeGaps();                 // clears every gap there is, and returns how many
engine.acknowledgeGaps({ cause: 'field input.' });   // only those whose cause begins with this
engine.acknowledgeGaps({ seen: gaps });   // only these, from gaps(), and only those nothing was lost on since
```

Say what you saw whenever somebody looked first. A plain call clears whatever
is there when it runs, a loss that arrived a moment before included.

`acknowledgeGaps` is for an operator who has looked at what was lost, or has
decided that serving matters more: every decision afterwards is made on
history that lacks those events. It is also the way back from a store that is
full of gaps ([docs/stores.md](docs/stores.md#what-refused-events-can-cost)).

Several refusals on one key are one gap, with the latest cause and a count. A
gap's time (`gap.at`) is never earlier than the event it stands for could
have been recorded at. In memory that is the lost event's own timestamp when
it is an integer, not behind the key's clock and not more than `max_horizon`
ahead of it. When it is not (a response stamped behind the key's clock or far
in the future, or with no usable timestamp; any response on a key that has no
clock yet), the gap has no time yet: it is dated when the next event is
recorded on the key, or by `prune(now)`, and does not clear before that. The
time is then that one, or the time the lost event claimed if that is later,
up to `max_horizon` later: so nobody can lock a key for good by stamping one
lost event in the far future. It is never dated by the clock of a key that
may have been idle since. In Postgres a gap is dated by the
database clock when it is written, or the key's clock if that is later. A
date only ever moves later.

A gap takes room like anything else: its reason is cut to 200 characters, and
in memory a key that holds nothing but a gap is counted against
`MemoryStore`'s `maxBytes`. When there is no room to remember which key lost
an event (the in-memory store is full; the Postgres engine cannot reach the
database and already holds `maxPendingGaps` unwritten gaps), the gap is not
dropped: it becomes the **store-wide gap** (`key: '*'`, `storeWide: true`;
`STORE_WIDE` is the name). In memory it denies every key the store did not
hold when it opened, since a key it did hold has its own gap. In Postgres it
denies every key, on every engine. It clears like any gap: `prune` once it
has aged out, or `acknowledgeGap('*')`. No single event can open it: it takes
as many distinct keys as there is room for. It stands for real losses whose
keys it cannot say, and acknowledging it gives those up: each refused event
that went into it says its key in `outcome.lostKey`, so log that.

**Alert on two fields of the outcome.** `outcome.storeWideGap` is set on the
refused event that opens the store-wide gap (or adds to it) and on every
decision denied because of it; `outcome.storeFull` on every event refused
because the in-memory store as a whole is full. Either means that keys which
lost nothing are being denied. `prune` returns the number of open gaps
(`gaps`) and of keys that hold nothing else (`gapOnlyKeys`): a number that
grows is refused history events piling up.

With the Postgres engine a gap is a row, written in a transaction of its own.
If it cannot be written (no connection, the key's lock not had within
`gapLockTimeoutMs`), the outcome carries `gapError` with `pending: true`: the
engine that lost the event keeps the gap in memory, denies the key itself,
and writes the gap before anything else in the next transaction it gets on
the key, and from a background retry. Until it is written no other engine on
the store knows of it; [docs/stores.md](docs/stores.md#a-gap-that-cannot-be-written)
states exactly what that leaves open. `engine.pendingGaps()` lists them, and
`await engine.close()` returns the ones a stopping process is about to
forget.

**The availability cost is real.** Anything that gets a history event refused
for a key locks that key: a tool whose output does not match the schema, a
response delivered out of order, a full key. The key stays locked until the
gap ages out or someone acknowledges it. If you would sooner carry on with
history that is known to be incomplete, set `onHistoryGap: 'report'`: the
engine then only reports (`recorded: false`, `reason`, `onRefused`), which is
what the reference does.

With partition pins, an event that cannot be attributed opens no gap under
either setting: one whose pinned field, or the principal (or other part of
the request) it mirrors, is missing or cannot be read, and one where the two
differ. An accessor, an inherited property and a value that is not well
formed cannot be read. Such an event does not say whose history it belongs to, and believing what it
claims would let anyone lock anyone else's key. It is reported, and only
reported. A refused request never opens a gap, with pins or without: it is
already denied. A history event whose partition key would be too long opens
none either, because nothing can depend on it: every request on that key is
refused by the same rule.

### Limits

Each limit refuses the event it stops (for a request: a deny, with a reason);
none of them drops history to make room.

| Option | Default | What it bounds |
|---|---|---|
| `historyLimit` | 100,000 | Events kept for one partition key. A full key refuses its own events; other keys are not affected. |
| `maxEventBytes` | 4 MiB | One event, by its size (below). (One event also holds at most 100,000 values, 16 Mi string characters and 128 levels of nesting, whatever this is set to: the reference's bounds.) |
| `maxWindowBytes` | 64 MiB | The events of one partition key, by their size, which is what a decision on it reads. |
| `new MemoryStore({ maxEvents, maxBytes })` | 1,000,000 events, 512 MiB | The in-memory store over all keys: its events, keys, gaps and indexes, by their size. |
| `stepBudget` | 500,000 | All the work of evaluating one decision, in steps ([docs/incremental.md](docs/incremental.md#the-step-budget)). Exhausted: a deny with `code: 'step-budget'`. |
| `cache: { maxEvents, maxBytes, maxKeys }` (Postgres engine) | 200,000 events, 128 MiB, 5,000 keys | The decoded events each process caches, over all keys, by their size (the indexes over them are not counted); the least recently used go first, and the key used last always stays. |
| `maxPendingGaps` (Postgres engine) | 10,000 keys | Gaps an engine holds that it could not write to the database yet. One more becomes the store-wide gap. |
| Gaps held for a store without `openGap` (not an option) | 10,000 keys | Gaps an engine keeps itself because its store tracks none. One more becomes a store-wide gap. |
| `MAX_KEY_LENGTH` | 4,096 characters, fixed | The text of a partition key (`engine.keyOf`), in which a character outside printable ASCII takes six. An event over it is refused and leaves no gap. |
| `MAX_TRACE_LINE_LENGTH` (`parseTrace`, `parseTraceLine`) | 16 Mi characters, fixed | One line of a trace. A longer one is refused before it is read. |
| `maxPendingPerKey`, `maxPending` | 1,000 and 10,000 | `processAsync` decisions waiting for a provider, per key and in all. Over: recorded and denied at once, `code: 'queue-full'`. |
| `maxPendingBytes` | 256 MiB | The events those waiting decisions hold, over all keys, by their size. They keep them after the store has let them expire, so this is beside `maxBytes`. Over: the same denial. One window may always wait. |

**Sizes are heap, not text.** Every size above is the engine's own upper
estimate of what the event holds in the JavaScript heap once it is stored
(`estimateBytes`): objects, maps and arrays at what V8 allocates for them,
numbers at 64 bytes, and text at two bytes a character plus 48. It is
computed once, when the event is copied at the boundary, and both stores use
that number, so they refuse the same events. It is not the length of the
event as text: a request of a few hundred characters counts as about 2,400
bytes. Measured against the heap over 27 shapes of event and 19 of store
(`test/heap-accounting.test.ts`), it is never less than the heap holds and at
most 2.0 times more for an event (text that V8 keeps at one byte a character)
and 1.53 times for a store.

Counted this way, the byte limits are what a key and a store reach first. By
default one partition key holds about 27,000 requests of a few fields
(64 MiB), and an in-memory store about 230,000 over all its keys (512 MiB).
`historyLimit` and `maxEvents` are reached first only once the byte limits
are raised.

**The defaults fit a 1 GiB heap.** An in-memory store filled to its default
limits holds at most 512 MiB by that count, and measured 348 to 544 MB of
heap in five ways of filling it, under `node --max-old-space-size=1024`. With
a further 250 MiB of expired events held by waiting decisions
(`maxPendingBytes`), it was 402 to 787 MiB in five more. Node's
own default heap is smaller than that on a small machine: give the process
the heap you size the store for. To hold more, raise both together, keeping
`maxBytes` at no more than half of `--max-old-space-size`:
`new MemoryStore({ maxBytes: 2 * 2 ** 30 })` with `--max-old-space-size=4096`.
With the Postgres engine the heap holds the window cache (128 MiB of events
by default, plus their indexes) and, while a decision runs, its key's window
(`maxWindowBytes`, 64 MiB).

Declare `max_horizon` in the event schema: it is what lets old events be
dropped safely. In memory, a key's expired events are dropped when that key is
next written; call `engine.prune(now)` on a timer to drop them for keys that
have gone quiet (`engine.prune(now, { dropEmptyKeys: true })` also forgets
keys with nothing left). [docs/stores.md](docs/stores.md) has the details for
both stores.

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

Most of these deny where the reference would allow. Not all of them: the
entries on time, limits and refused requests say where an event that the
reference keeps is not in history here, and what follows from that.

- **A policy that errors denies the request.** Cedar skips an erroring policy,
  which can silently drop a `forbid`. The type checker rules out type errors,
  but not every error a request can cause (an integer overflow, a missing
  entity). Set `onPolicyError: 'skip'` for Cedar's behaviour. `'skip'` skips
  a Cedar evaluation error and nothing else: a limit of the engine (the step
  budget, the bound on walking an entity hierarchy), an internal error, a
  provider failure and an open history gap deny under both settings. The
  reference has no `'skip'`: it denies on every one of these.
- **Validation always runs.** The reference lets you authorize against an
  unvalidated policy set; here the constructor refuses, and no option turns
  that off. 18 corpus cases are policy sets the reference's own validator
  rejects but its test harness replays anyway. The conformance run replays
  them the same way, through a path only the tests can reach, and reports
  them separately.
- **Diagnostics.** A policy set is refused exactly when the reference refuses
  it, on every corpus case and on every case of the validator audit
  ([docs/validator-audit.md](docs/validator-audit.md)) except those the audit
  lists under a row marked `by design` (the entries of this section). The
  text can differ: it carries no
  source spans, only the first finding is reported, and when a set is wrong
  in two ways the two sides can name different ones (Cedar type errors come
  before temporal ones here; macro expansion and its budget come before the
  temporal checks).
- **Fail-closed reasons.** A decision fails closed for the reasons the
  reference gives, in its order (no principal or resource; an event that does
  not conform to the event schema, which is not recorded; a request that does
  not conform to the action schema, and supplied entities that do not conform
  to the Cedar schema, which are recorded). `test/reference-differential.ts`
  compares each with recorded reference output. Three texts differ: the
  sentence after `nonconforming decision event:` is this implementation's own;
  an extension value is named by its type (`an ipaddr`) where the reference
  quotes its source text; and where supplied entity data holds text that is
  not a value of an extension type, the reference ends the error with Cedar's
  account of why (`too many digits after the decimal in ...`) and this ends it
  by quoting the text.
- **Cedar schemas.** Only the Cedar schema syntax is read (not the JSON
  format), and `external` declarations are refused by name. The reference
  reports an `external` name once per policy, so it loads such a schema with
  no policies; here it is refused either way.
- **Nesting.** Text nested more than 32 levels deep is refused as the
  reference refuses it, by the same measures (`src/limits.ts`): the brackets
  and `if`s open at once in policy text, the brackets and operand keywords of
  a temporal block, the depth of the tree a condition, scope operand or macro
  body parses to, the same depth once macros are expanded, and the brackets
  open at once in an event schema (32) and in a Cedar schema (64). Input
  nested 100,000 deep of any kind is a `DogwoodError`, not a stack overflow.
  Two limits here have no counterpart in the reference. A schema type nested
  more than 200 levels through the common types it names is refused (`type
  nesting is too deep`) and loads in the reference: types are walked
  recursively here, and 200 levels takes at least four declarations each at
  the reference's own 64-bracket limit. And a policy set may make the engine
  take at most 1,000,000 steps down the entity and action hierarchies of its
  schema (`hierarchy-budget`): the members of a group are found when a scope
  first names it, so a chain of 100,000 action groups loads, and naming some
  1,400 groups of one chain, one scope each, does not. The reference builds
  the whole closure instead, which takes it 3 seconds for a chain of 2,000
  groups and more than 4 GiB for one of 4,000.
- **A refused history event locks its key.** When the reference refuses a
  history-only event it reports that and carries on: later decisions are made
  over history that lacks the event, so a `forbid` that depends on it does not
  fire. Here the key is denied until the gap clears or is acknowledged
  ([History gaps](#history-gaps)), because a fail-closed authorizer should
  not allow on history it knows to be incomplete. `onHistoryGap: 'report'`
  gives the reference's behaviour. Three corpus cases are allowed by the
  reference and denied here by default (`test/fixtures/history-gap-differences.json`;
  `npm run conformance` replays every case both ways and fails if the list
  changes). Their event schema has no pins, so all history is one key:
  - `temporal_only/0236_null_required_field_temporal_join`: a `Login` response
    whose required `input.user` is null is refused. The reference then allows
    bob's `Read` on bob's own login, which the lost response does not bear on;
    the engine cannot know which fact was lost, only that one was.
  - `temporal_only/0237_null_field_one_permit_errors`: the same refused
    response, after which the reference allows alice's `Read` through a second
    permit. Denied here for the same reason.
  - `temporal_only/0238_null_field_forbid_errors_permit_fires`: a `Suspend`
    response whose required `input.user` is null is refused, and the reference
    then allows alice's `Read`: the `forbid` on a suspension has nothing to
    match. This is the case the default exists for.
- **Time is per partition key, and never runs backwards on a key.** An event
  stamped earlier than the last event of its own key is refused. (A key does
  not see other keys' events, so one key's clock cannot refuse another's.) The
  reference's live authorizer has one clock for all keys and refuses the same
  way; its `replay` does not check order at all and takes such an event into
  history. What follows here: a refused request is denied and is not in
  history; a refused response or error opens a gap on its key, so the next
  decision on it is denied where the reference's `replay` would decide over
  the out-of-order event. Under `onHistoryGap: 'report'` the event is simply
  missing, and a `forbid` that depends on it does not fire: that combination
  allows where the reference's `replay` denies. `monotonicTime: false` turns
  the check off (and eviction with it) for replaying recorded traces.
- **With `monotonicTime: false`, a pinned history is read in the order its
  events arrived.** When a partition key's own timestamps go backwards
  (which only that option admits), `previous` is the key's event before this
  one and `since` looks at every event of the key after its anchor, as the
  reference's specification and its partitioned mode read them. The
  reference's `replay` evaluates a formula rewritten over one history for all
  keys, in which an event of the key stamped outside the window is not there:
  on `Read @36, Pay @41, Write @40` with `forbid ... previous within 5s Read`
  it denies the Write and this engine allows it. The reference's documents
  put such a trace outside its contract and its own two modes disagree on it;
  the two readings are the same whenever a key's timestamps never decrease,
  and `formerly`, an unpinned event schema, and a pin that is not on every
  kind never differ. `test/reference-differential.ts` holds 180 recorded
  cases (`unordered:`), 40 of which differ, all this way (security review
  G-33). Do not decide live traffic with `monotonicTime: false`.
- **A refused request is denied, and is not in history.** The reference
  records some requests that are refused here: one stamped behind its key's
  clock (in `replay`), and one with a timestamp beyond 2^53. A later policy
  that counts or forbids on past attempts sees them in the reference and not
  here. The request itself is denied in every case.
- **Limits.** One partition key holds at most `historyLimit` events and
  `maxWindowBytes` bytes, one event at most `maxEventBytes`, and a decision
  takes at most `stepBudget` steps. The reference has none of the
  first three (it bounds one event's values, string length and nesting, which
  are applied here too) and bounds evaluation differently. A request stopped
  by a limit is denied with the reason; a history-only event stopped by one is
  refused and opens a gap. Nothing is ever dropped to make room. The sizes
  are estimates of heap ([Limits](#limits)), so an event of 16 Mi characters,
  which the reference's bounds allow, is over the default `maxEventBytes`
  here (4 MiB, which is about 2 Mi characters of text in an event that logs
  it once); raise the limit, and the heap, to take one.
- **A partition key is at most 4,096 characters** (`MAX_KEY_LENGTH`). The
  reference has no such bound. The key is the JSON text of the pinned values
  (`[{"entity":["Ops::Agent","alice"]}]`), with every character outside
  printable ASCII written as `\uXXXX`. So with the default pins, a principal
  whose type and id are together more than about 4,070 ASCII characters, or
  about 680 characters of any other script (340 emoji), cannot be authorized:
  its requests are denied and its history events refused, each with the
  reason. Gaps are kept under this text, and without a bound one refused
  event with an enormous id could use up the room for all of them, which
  denies every key (security review G-40). Such a history event leaves no gap,
  and that is not failing open: a decision on its key would have to come from
  a request with the same pinned values, and that request is refused. No case
  of the reference's corpora, of the recorded cases or of the differential
  comes near the bound: the longest key in any of them is 85 characters.
- **A trace line is at most 16 Mi characters** (`MAX_TRACE_LINE_LENGTH`,
  16,777,216 UTF-16 code units). The reference's reader has no bound on a
  line. A longer line is refused (`a trace line longer than the limit of
  16777216 characters`) before any of it is read; the reader's cost is linear
  in the line (`test/trace-linearity.test.ts`), at most a few hundred
  nanoseconds a character for a line nested to the 128-level limit.
- **Timestamps are exact to 2^53 - 1 seconds.** The reference keeps a
  timestamp as a 64-bit integer. Here it is a JavaScript number, and an event
  stamped beyond 2^53 - 1 is refused.
- **Intervals longer than 2^53 - 1 seconds** (285 million years) are refused,
  in a `within` window that a condition uses and in the event schema's
  `max_window` and `max_horizon`. The reference reads them up to 2^63 - 1
  seconds. Time is a JavaScript number here, so a longer interval could not be
  compared exactly; everything the reference refuses is still refused. (A
  window in the body of a macro that nothing calls is checked by neither.)
- **Traces.** `parseTrace` reads what the reference's trace reader reads and
  refuses what it refuses (`test/reference-differential.ts` holds 59
  spellings with recorded reference output); the timestamps above are the
  exception. Text that claims to be a decimal or an extension value but is not
  one Cedar accepts (`1.50000`, `ip("999.0.0.1")`) is kept as the reference
  keeps it: in a logged field the event is refused; in the request context or
  in entity data the request is recorded and denied.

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
11. Each structure of `providers.json` must be written as an object. The
    reference also reads one written as an array of its members in the order
    of its Rust source, which nothing documents.
12. Declarations passed as a JavaScript object may nest 127 levels, read or
    not; as text, only what is read is limited (to 127, as in the reference).

## Before relying on it

- By default history lives in memory, in one process (`MemoryStore`), and is
  gone after a restart: with an empty history a `permit` gated on the past
  denies, but a `forbid` gated on the past does not fire. Either replay your
  stored events through `process` before serving requests, or use the Postgres
  store.
- In memory, history gaps and each key's clock are gone after a restart too,
  and a key's expired events are dropped when the key is next written:
  run `engine.prune(now)` on a timer, or keys that go quiet keep their last
  events until the store's caps (`maxEvents`, `maxBytes`) refuse new ones.
  `prune(now)` is also what dates and removes the gaps of keys that nothing
  is written to, and (`dropEmptyKeys`) the keys that held only a gap.
- `MemoryStore.events(key)`, `engine.plan()` and `engine.gaps()` return
  copies: changing what they return changes nothing the engine decides from.
- With a store of your own that does not track gaps (no `openGap`), the
  engine keeps them itself: they deny on that engine only and do not outlive
  the process (`outcome.gapError.held`;
  [docs/stores.md](docs/stores.md#the-interface)).
- With the Postgres engine, a gap that could not be written is known to the
  engine that lost the event and to no other until it is written
  ([History gaps](#history-gaps)). Watch `outcome.gapError`, call
  `engine.close()` when a process stops, and treat what it returns as an
  incident.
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
  a second time unless you pass the same `idempotencyKey` both times. An
  idempotency key must be chosen by your own trusted code (a request id your
  gateway assigns), never by the party being authorized: whoever can present
  a key is given that request's stored verdict again. A stored allow is
  repeated only under the same policies, for `maxReplayAgeSeconds` (300 by
  default), and on a key with no open gap; otherwise the retry is denied.
- A decision reads only its own partition key's events, and temporal
  conditions are evaluated from per-key indexes rather than by rescanning the
  key's window, so the cost of a decision does not grow with the key
  ([docs/incremental.md](docs/incremental.md) has the design and the limits,
  [docs/performance.md](docs/performance.md) the measurements; `engine.plan()`
  reports how each condition is evaluated).
  History is still held in full: declare `max_horizon` in the event schema so
  old events are dropped, and mind `historyLimit` (100,000 events per key by
  default).
- Every decision has a step budget (`stepBudget`, 500,000 by default) that
  bounds all the work it does; a decision that runs out is denied
  (`code: 'step-budget'`). The worst decisions measured under the default
  options take 0.16 to 0.19 seconds at the median and 0.28 for the slowest
  single one (0.18 to 0.25 and 0.37 with `incremental: false`), on a busy
  machine and on keys as long as the default limits allow; raising
  `maxWindowBytes` or `stepBudget` raises that.
  Role-based sets are far inside it (10,000 policies
  `principal in Group::"..."` and a principal in 1,000 groups: 21,000 steps);
  a rule that compares a set-valued field with every event of its window runs
  out where members times events passes 250,000. Indexed decisions take a
  handful of steps. A count of distinct values, or a sum over them
  (`enumerating` in `engine.plan()`), reads every matching event of its
  window on every decision, at 5 steps each: it runs out where its window
  holds about 100,000 of them. Without
  an index (`incremental: false`, the Postgres store with `cache: false`, a
  custom store that keeps none, a condition `engine.plan()` reports as
  partial or rescanning) a decision takes a few steps per event in its
  window, and the default budget denies it on keys of several tens of
  thousands of events ([docs/incremental.md](docs/incremental.md) has the
  exact figures).
- With the Postgres store each process caches the decoded events of the keys
  it uses, checked against the database inside every transaction; a key's
  gap, clock and limits are never cached. Rows edited behind the store's back
  (not through the store) are the one thing that check does not see: call
  `engine.invalidateCaches()` after any such change.
- It has been tested against the corpora above and has had no independent
  security review.

## Build and test

    npm ci --ignore-scripts
    npm run typecheck        # the core alone, the Postgres entry with Node's types, src/ and test/, then scripts/
    npm test                 # every test/**/*.test.ts, with node --test
    npm run build            # compiled ESM and .d.ts files in dist/
    DOGWOOD_REPO=/path/to/dogwood npm run conformance
    DOGWOOD_REPO=/path/to/dogwood node test/incremental/equivalence.ts --corpora   # incremental against rescanning evaluation
    node test/incremental/equivalence.ts --seed 1 --decisions 50000                # the same on generated policies and traces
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
