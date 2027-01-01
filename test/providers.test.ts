import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { DogwoodError, Engine, decimal, parseTraceLine, type Options, type ProviderData, type ProviderImplementation, type ProviderOptions } from '../src/index.ts';
import type { ProviderArgExpr } from '../src/ast.ts';
import { unvalidated } from '../src/internal/unvalidated.ts';
import { REFERENCE_CONTEXT_FALLBACK, resolveArg } from '../src/providers.ts';
import { CASES, compare, recorded } from './provider-differential.ts';

const schema = `
namespace App {
  entity User = { team?: String };
  entity Doc;
  entity Urgency enum ["low", "high"];
  action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { document: String, note?: String, size?: Long, urgency?: Urgency } } };
  action "Approve" appliesTo { principal: [User], resource: [Doc], context: { input: { document: String } } };
}`;

const string = { paramType: 'string' }, integer = { paramType: 'integer' }, bool = { paramType: 'bool' }, dec = { paramType: 'decimal' };
const record = (fields: Record<string, object>, required = Object.keys(fields)) => ({ paramType: 'record', fields, required });
/** `Risk::Score(text) -> { score: decimal, ok: bool }` with methods, and a few more to call. */
const declarations = {
  entityTypes: { 'Risk::Level': { enum: ['LOW', 'HIGH'] } },
  availableProviders: {
    'Risk::Score': {
      argumentTypes: [string],
      outputType: record({ score: dec, ok: bool }),
      availableMethods: {
        above: { argumentTypes: [dec], outputType: bool },
        level: { argumentTypes: [], outputType: { paramType: 'entity', entityType: 'Risk::Level' } },
      },
    },
    'Risk::Other': { argumentTypes: [string], outputType: record({ ok: bool }) },
    'Risk::Echo': {
      argumentTypes: [string, integer, { paramType: 'set', items: string }, dec, bool, { paramType: 'entity', entityType: 'App::Urgency' }],
      outputType: record({ ok: bool }),
    },
  },
};

const READ = 'principal, action == App::Action::"Read", resource';
const read = (ts: number, document: string, extra = '', who = 'alice', action = 'Read') => {
  const input = `{ document: ${JSON.stringify(document)}${extra} }`;
  return parseTraceLine(`@${ts} scope(principal: App::User::"${who}", resource: App::Doc::"d") request_context(input: ${input}) ` +
    `App::Action::"${action}"::request(input: ${input}, callerPrincipal: App::User::"${who}", callerResource: App::Doc::"d", requestId: "r${ts}")`);
};
const engine = (policies: string, implementations: ProviderOptions['implementations'], more: Partial<ProviderOptions> = {}, options: Partial<Options> = {}) =>
  new Engine({ policies, schema, providers: { declarations, implementations, ...more }, ...options });
const score = (value: string, ok = true) => ({ score: decimal(value), ok });
const okPolicy = `permit (${READ}) when { Risk::Score(context.input.document).ok };`;

test('a synchronous provider decides through process', () => {
  const e = engine(okPolicy, { 'Risk::Score': ([text]) => score('0.1', text === 'fine') });
  assert.deepEqual(e.process(read(0, 'fine')).decision, { allowed: true, rules: [0], errors: [] });
  assert.equal(e.process(read(1, 'bad')).decision?.allowed, false);
  assert.deepEqual(e.warnings, []);
});

test('an asynchronous provider decides through processAsync, and a synchronous one does too', async () => {
  const e = engine(`permit (${READ}) when { Risk::Score(context.input.document).ok && Risk::Other(context.input.document).ok };`, {
    'Risk::Score': async ([text]) => { await sleep(2); return score('0.1', text === 'fine'); },
    'Risk::Other': () => ({ ok: true }),
  });
  assert.deepEqual((await e.processAsync(read(0, 'fine'))).decision, { allowed: true, rules: [0], errors: [] });
  assert.equal((await e.processAsync(read(1, 'bad'))).decision?.allowed, false);
});

test('arguments arrive as typed plain data, and an absent one as null', () => {
  let seen: readonly ProviderData[] = [];
  const e = engine(
    `permit (${READ}) when { Risk::Echo(context.input.note, context.input.size, [context.input.document, "lit"], decimal("0.25"), true, context.input.urgency).ok };`,
    { 'Risk::Echo': (args) => { seen = args; return { ok: true }; } },
  );
  assert.equal(e.process(read(0, 'doc', ', note: "n", size: 7, urgency: App::Urgency::"high"')).decision?.allowed, true);
  // An enum entity at a declared `entity` argument is its id.
  assert.deepEqual(seen, ['n', 7n, ['doc', 'lit'], decimal('0.25'), true, 'high']);
  assert.ok(Object.isFrozen(seen) && Object.isFrozen(seen[2]));
  assert.equal(e.process(read(1, 'doc')).decision?.allowed, true);
  assert.deepEqual(seen, [null, null, ['doc', 'lit'], decimal('0.25'), true, null]);
});

test('an argument is read at the path the policy names and nowhere else', () => {
  // The reference falls back to a top-level context attribute with the path's last name when the
  // path itself is absent (its specification does not). Here an absent path is absent.
  const twoNotes = `namespace App { entity User; entity Doc;
    action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { document: String, note?: String }, note: String } }; }`;
  let seen: ProviderData = 'unset';
  const e = new Engine({
    policies: `permit (${READ}) when { Risk::Other(context.input.note).ok };`, schema: twoNotes,
    providers: { declarations, implementations: { 'Risk::Other': ([x]) => { seen = x!; return { ok: true }; } } },
  });
  const line = (input: string) => parseTraceLine(`@0 scope(principal: App::User::"a", resource: App::Doc::"d") request_context(input: ${input}, note: "top") ` +
    `App::Action::"Read"::request(input: ${input}, note: "top", callerPrincipal: App::User::"a", callerResource: App::Doc::"d", requestId: "r")`);
  assert.equal(e.process(line('{ document: "d" }')).decision?.allowed, true);
  assert.equal(seen, null);
  assert.equal(e.process(line('{ document: "d", note: "inner" }')).decision?.allowed, true);
  assert.equal(seen, 'inner');

  // Which of the two is in force is one internal switch. Both positions, on the same requests:
  assert.equal(REFERENCE_CONTEXT_FALLBACK, false);
  const note: ProviderArgExpr = { a: 'path', root: 'context', path: ['input', 'note'] };
  const missing = line('{ document: "d" }'), present = line('{ document: "d", note: "inner" }');
  assert.equal(resolveArg(note, missing, false), null);
  assert.equal(resolveArg(note, missing, true), 'top', 'the reference reads the top-level attribute of the same name');
  assert.equal(resolveArg(note, present, false), 'inner');
  assert.equal(resolveArg(note, present, true), 'inner');
  // The reference also drops leading `context` segments of the path.
  const doubled: ProviderArgExpr = { a: 'path', root: 'context', path: ['context', 'note'] };
  assert.equal(resolveArg(doubled, missing, false), null);
  assert.equal(resolveArg(doubled, missing, true), 'top');
  assert.deepEqual(resolveArg({ a: 'set', items: [note] }, missing, true), ['top']);
});

test('output methods get the stage before them, and an enum output is an entity of that enum', async () => {
  const impl: ProviderImplementation = {
    evaluate: ([text]) => score(text === 'risky' ? '0.9' : '0.2'),
    methods: {
      above: (input, [threshold]) => (input as { score: { v: bigint } }).score.v > (threshold as { v: bigint }).v,
      level: async (input) => ((input as { score: { v: bigint } }).score.v > 5000n ? 'HIGH' : 'LOW'),
    },
  };
  const policies = `
    permit (${READ}) when { Risk::Score(context.input.document).above(decimal("0.5")) };
    permit (${READ}) when { Risk::Score(context.input.document).level() == Risk::Level::"LOW" };`;
  const e = engine(policies, { 'Risk::Score': impl });
  assert.deepEqual((await e.processAsync(read(0, 'risky'))).decision?.rules, [0]);
  assert.deepEqual((await e.processAsync(read(1, 'calm'))).decision?.rules, [1]);
  // The asynchronous method cannot be waited for by `process`.
  assert.match(e.process(read(2, 'calm')).decision!.errors[0]!, /provider `Risk::Score`: method `level` is asynchronous/);
});

test('a provider that throws denies, with a reason naming it', async () => {
  const sync = engine(okPolicy, { 'Risk::Score': () => { throw new Error('backend down'); } });
  assert.deepEqual(sync.process(read(0, 'x')).decision, { allowed: false, rules: [], errors: ['provider `Risk::Score` failed: backend down'] });
  const rejecting = engine(okPolicy, { 'Risk::Score': async () => { throw new Error('backend down'); } });
  assert.deepEqual((await rejecting.processAsync(read(0, 'x'))).decision, { allowed: false, rules: [], errors: ['provider `Risk::Score` failed: backend down'] });
  // A failure is not an ordinary policy error: it denies even when policy errors are skipped.
  const skipping = engine(`permit (${READ});\n${okPolicy}`, { 'Risk::Score': () => { throw new Error('backend down'); } }, {}, { onPolicyError: 'skip' });
  assert.equal(skipping.process(read(0, 'x')).decision?.allowed, false);
});

test('a provider that runs out of time denies', async () => {
  let aborted = false;
  const slow = engine(okPolicy, {
    'Risk::Score': (_, info) => new Promise<ProviderData>((resolve) => {
      info.signal.addEventListener('abort', () => { aborted = true; });
      setTimeout(() => resolve(score('0.1')), 500).unref();
    }),
  }, { timeoutMs: 20 });
  const started = performance.now();
  const d = (await slow.processAsync(read(0, 'x'))).decision!;
  assert.deepEqual(d, { allowed: false, rules: [], errors: ['provider `Risk::Score` timed out (the limit is 20 ms)'] });
  assert.ok(performance.now() - started < 400, 'the decision did not wait for the provider');
  assert.ok(aborted, 'the provider was told to stop');

  // A synchronous call cannot be interrupted: it is timed, and its answer is discarded when it overran.
  const busy = engine(okPolicy, {
    'Risk::Score': { evaluate: () => { const until = performance.now() + 30; while (performance.now() < until); return score('0.1'); }, timeoutMs: 5 },
  });
  const late = busy.process(read(0, 'x')).decision!;
  assert.equal(late.allowed, false);
  assert.match(late.errors[0]!, /^provider `Risk::Score` timed out \(took \d+ ms; the limit is 5 ms\)$/);
});

test('an output that is not of the declared type denies', () => {
  const deny = (output: unknown, reason: RegExp) => {
    const e = engine(okPolicy, { 'Risk::Score': () => output as ProviderData });
    const d = e.process(read(0, 'x')).decision!;
    assert.equal(d.allowed, false, `output ${String(output)}`);
    assert.match(d.errors[0]!, reason);
  };
  deny('HIGH', /^nonconforming provider output: the output of `Risk::Score` is a String, but its declared type is `\{ ok: Bool, score: decimal \}`$/);
  deny({ score: decimal('0.1'), ok: 'yes' }, /the output of `Risk::Score`: `ok` is a String, but its declared type is `Bool`/);
  deny({ score: decimal('0.1') }, /lacks the attribute `ok`/);
  deny({ score: decimal('0.1'), ok: true, extra: 1 }, /has the attribute `extra`, which its type .* does not declare/);
  deny({ score: '0.1', ok: true }, /`score` is a String, but its declared type is `decimal`/);
  deny(null, /is no value/);
  deny(undefined, /is no value/);
  // Not provider data at all.
  deny({ score: 0.1, ok: true }, /provider `Risk::Score` returned an unsupported value type \(a number that is not a safe integer\)/);
  deny(new Map([['ok', true]]), /returned an unsupported value type \(not a plain object\)/);
  deny({ score: decimal('0.1'), ok: () => true }, /returned an unsupported value type \(function\)/);
  deny({ score: decimal('0.1'), ok: true, extra: 'x'.repeat(64 * 1024 + 1) }, /returned a string longer than 65536 characters/);
  deny({ score: decimal('0.1'), ok: true, extra: new Array(4097).fill(1) }, /returned a set of more than 4096 elements/);
});

test('an enum output outside its declared values denies', () => {
  const policies = `permit (${READ}) when { Risk::Score(context.input.document).level() == Risk::Level::"LOW" };`;
  const e = engine(policies, { 'Risk::Score': { evaluate: () => score('0.1'), methods: { level: (_, __, info) => (info.method === 'level' ? 'MEDIUM' : 'LOW') } } });
  assert.deepEqual(e.process(read(0, 'x')).decision?.errors, ['provider `Risk::Score`: `MEDIUM` is not a member of `Risk::Level`']);
});

// The reference runs every provider call of the policy set for every decision, and any failure denies.
const guarded = `
  permit (${READ});
  forbid (${READ}) when { context.input.document == "check" && Risk::Score(context.input.document).ok };`;

test('by default every call runs for every decision, so a failing provider denies even where evaluation would not reach it', () => {
  let calls = 0;
  const e = engine(guarded, { 'Risk::Score': () => { calls++; throw new Error('backend down'); } });
  assert.deepEqual(e.process(read(0, 'plain')).decision, { allowed: false, rules: [], errors: ['provider `Risk::Score` failed: backend down'] });
  assert.equal(calls, 1);
});

test('with evaluation "reached", a call runs only if evaluation reaches it, and fails the decision only then', async () => {
  let calls = 0;
  const e = engine(guarded, { 'Risk::Score': () => { calls++; throw new Error('backend down'); } }, { evaluation: 'reached' });
  // `&&` short-circuits: the provider is not asked, so its failure cannot deny.
  assert.deepEqual(e.process(read(0, 'plain')).decision, { allowed: true, rules: [0], errors: [] });
  assert.equal(calls, 0);
  assert.deepEqual(e.process(read(1, 'check')).decision, { allowed: false, rules: [], errors: ['provider `Risk::Score` failed: backend down'] });
  assert.equal(calls, 1);
  assert.deepEqual((await e.processAsync(read(2, 'plain'))).decision, { allowed: true, rules: [0], errors: [] });
  assert.equal((await e.processAsync(read(3, 'check'))).decision?.allowed, false);
  // A policy whose scope does not match is not evaluated either.
  assert.equal(e.process(read(4, 'check', '', 'alice', 'Approve')).decision?.errors.length, 0);
  assert.equal(calls, 2);
});

test('within one decision a call is made once per distinct argument list, and nothing is kept between decisions', async () => {
  for (const evaluation of ['all', 'reached'] as const) {
    const calls: string[] = [];
    const above: string[] = [];
    const policies = `
      permit (${READ}) when { Risk::Score(context.input.document).ok };
      permit (${READ}) when { Risk::Score(context.input.document).ok && Risk::Score(context.input.document).above(decimal("0.5")) };
      permit (${READ}) when { Risk::Score(context.input.document).above(decimal("0.50")) || Risk::Score("other").ok };
      permit (${READ}) when { Risk::Score(context.input.document).above(decimal("0.7")) };`;
    const e = engine(policies, {
      'Risk::Score': {
        evaluate: async ([text]) => { calls.push(String(text)); await sleep(1); return score('0.6'); },
        methods: { above: (input, [t]) => { above.push(String((t as { v: bigint }).v)); return (input as { score: { v: bigint } }).score.v > (t as { v: bigint }).v; } },
      },
    }, { evaluation });
    assert.deepEqual((await e.processAsync(read(0, 'doc'))).decision?.rules, [0, 1, 2]);
    // `decimal("0.5")` and `decimal("0.50")` are the same argument. Under "reached" the `||` never asks about "other".
    assert.deepEqual(calls, evaluation === 'all' ? ['doc', 'other'] : ['doc'], evaluation);
    assert.deepEqual(above.sort(), ['5000', '7000'], evaluation);
    await e.processAsync(read(1, 'doc'));
    assert.equal(calls.filter((c) => c === 'doc').length, 2, 'a later decision asks again');
  }
});

test('an asynchronous provider reached from process denies with a reason, and is not left to reject unhandled', async () => {
  const e = engine(okPolicy, { 'Risk::Score': async () => { throw new Error('late'); } });
  assert.deepEqual(e.process(read(0, 'x')).decision, {
    allowed: false, rules: [], errors: ['provider `Risk::Score` is asynchronous, and `process` cannot wait for it; use `processAsync`'],
  });
  await sleep(5); // An unhandled rejection here would fail the test run.
});

test('concurrent processAsync calls are decided in call order, and each event is recorded once', async () => {
  // Reading needs an approval of the same document earlier in history; approving asks a slow provider.
  const policies = `
    permit (principal, action == App::Action::"Approve", resource) when { Risk::Score(context.input.document).ok };
    permit (${READ}) when temporal { formerly within 1h App::Action::"Approve"::request{ input.document: context.input.document } };`;
  const order: string[] = [];
  const make = () => engine(policies, {
    'Risk::Score': async ([text]) => { order.push(`start ${String(text)}`); await sleep(25); order.push(`end ${String(text)}`); return score('0.1'); },
  });

  const e = make();
  const approve = e.processAsync(read(0, 'a', '', 'alice', 'Approve')).then((o) => { order.push('approve decided'); return o; });
  const readIt = e.processAsync(read(1, 'a')).then((o) => { order.push('read decided'); return o; });
  const [first, second] = await Promise.all([approve, readIt]);
  assert.equal(first.decision?.allowed, true);
  // The read was submitted while the approval was still waiting on its provider, yet it sees the approval.
  assert.equal(second.decision?.allowed, true);
  // In "all" mode the read's decision also runs the provider (its argument is present there too).
  assert.deepEqual(order, ['start a', 'end a', 'approve decided', 'start a', 'end a', 'read decided']);

  // The other way round, the read comes first and there is nothing to see yet.
  const other = make();
  const [early] = await Promise.all([other.processAsync(read(0, 'a')), other.processAsync(read(1, 'a', '', 'alice', 'Approve'))]);
  assert.equal(early.decision?.allowed, false);

  // A decision that waits twice (provider, then its method) still appends its event once: a second append would not fit.
  const twice = engine(`permit (${READ}) when { Risk::Score(context.input.document).above(decimal("0.5")) };`, {
    'Risk::Score': { evaluate: async () => score('0.9'), methods: { above: async () => true } },
  }, {}, { historyLimit: 1 });
  assert.deepEqual(await twice.processAsync(read(0, 'a')), { recorded: true, decision: { allowed: true, rules: [0], errors: [] } });
  assert.equal((await twice.processAsync(read(1, 'a'))).reason, 'history is full');
});

test('independent calls of one decision wait together, not one after another', async () => {
  const order: string[] = [];
  const slow = (name: string) => async () => { order.push(`start ${name}`); await sleep(15); order.push(`end ${name}`); return name === 'score' ? score('0.1') : { ok: true }; };
  const e = engine(`permit (${READ}) when { Risk::Score(context.input.document).ok && Risk::Other(context.input.document).ok };`, { 'Risk::Score': slow('score'), 'Risk::Other': slow('other') });
  assert.equal((await e.processAsync(read(0, 'x'))).decision?.allowed, true);
  assert.deepEqual(order.slice(0, 2), ['start score', 'start other']);
});

test('a synchronous decision made while an asynchronous one waits is ordered after it', async () => {
  const policies = `
    permit (principal, action == App::Action::"Approve", resource) when { Risk::Score(context.input.document).ok };
    permit (${READ}) when temporal { formerly within 1h App::Action::"Approve"::request{ input.document: context.input.document } };`;
  const e = engine(policies, { 'Risk::Score': ([text]) => (text === 'slow' ? sleep(10).then(() => score('0.1')) : score('0.1')) }, { evaluation: 'reached' });
  const pending = e.processAsync(read(0, 'slow', '', 'alice', 'Approve'));
  // The approval is already in history (an idle engine appends on the call), so this read sees it.
  assert.equal(e.process(read(1, 'slow')).decision?.allowed, true);
  assert.equal((await pending).decision?.allowed, true);
  // And the approval was decided against history as it was when it arrived, whatever came in meanwhile.
  const order = engine(`permit (principal, action == App::Action::"Approve", resource)
    when { Risk::Score(context.input.document).ok } unless temporal { formerly within 1h App::Action::"Read"::request{ input.document: context.input.document } };
    permit (${READ});`, { 'Risk::Score': () => sleep(5).then(() => score('0.1')) });
  const approval = order.processAsync(read(0, 'doc', '', 'alice', 'Approve'));
  assert.equal(order.process(read(1, 'doc')).recorded, true);
  assert.equal((await approval).decision?.allowed, true, 'the later read is not in the history this decision sees');
  assert.equal((await order.processAsync(read(2, 'doc', '', 'alice', 'Approve'))).decision?.allowed, false, 'the next approval does see it');
});

test('a policy set that cannot work is rejected at load', () => {
  const ok = { 'Risk::Score': { evaluate: () => score('0.1'), methods: { above: () => true, level: () => 'LOW' } } };
  const rejects = (policies: string, implementations: ProviderOptions['implementations'], reason: RegExp, options: Partial<Options> = {}) =>
    assert.throws(() => engine(policies, implementations, {}, options), (e) => e instanceof DogwoodError && reason.test(e.message), `${policies} should be rejected for ${reason}`);
  // Undeclared provider, with and without validation.
  rejects(`permit (${READ}) when { Risk::Nope(context.input.document).ok };`, ok, /provider `Risk::Nope` is not present in the provider declarations/);
  assert.throws(() => unvalidated(() => new Engine({ policies: `permit (${READ}) when { Risk::Nope(context.input.document).ok };`, schema, providers: { declarations, implementations: ok } })),
    (e) => e instanceof DogwoodError && /provider `Risk::Nope` has no implementation/.test(e.message));
  // Undeclared method, wrong arity, wrong argument type.
  rejects(`permit (${READ}) when { Risk::Score(context.input.document).nope() };`, ok, /provider `Risk::Score`: method `nope` is not declared \(declared methods on `Risk::Score` are: above, level\)/);
  rejects(`permit (${READ}) when { Risk::Score().ok };`, ok, /provider `Risk::Score` expects 1 argument\(s\) but got 0/);
  rejects(`permit (${READ}) when { Risk::Score(context.input.document, "x").ok };`, ok, /expects 1 argument\(s\) but got 2/);
  rejects(`permit (${READ}) when { Risk::Score(5).ok };`, ok, /provider `Risk::Score`: argument of type `integer` does not match the declared `string`/);
  rejects(`permit (${READ}) when { Risk::Score(context.input.size).ok };`, ok, /argument `context.input.size` has type `Long` on action `App::Action::"Read"` but the provider declares argument type `string`/);
  rejects(`permit (${READ}) when { Risk::Score(context.input.missing).ok };`, ok, /argument `context.input.missing` is not present in the context of action `App::Action::"Read"`/);
  rejects(`permit (${READ}) when { Risk::Score(context.input.document).above("high") };`, ok, /method `above` argument of type `string` does not match the declared `decimal`/);
  rejects(`permit (${READ}) when { Risk::Score(context.input.document).above() };`, ok, /method `above` expects 1 argument\(s\) but got 0/);
  // The output is typed too: `score` is a decimal, and `nope` is not an attribute of it.
  // (Cedar's words, as the reference reports them: the call's value is the context attribute lowering gives it.)
  rejects(`permit (${READ}) when { Risk::Score(context.input.document).score > 1 };`, ok, /^for policy `policy_0`, unexpected type: expected .*Long but saw decimal$/);
  rejects(`permit (${READ}) when { Risk::Score(context.input.document).nope };`, ok, /^for policy `policy_0`, attribute `providers\.policy_0_p_0\.nope` in context for App::Action::"Read" not found$/);
  rejects(`permit (${READ}) when { Risk::Score(context.input.document).level() == Risk::Level::"MEDIUM" };`, ok, /is of an enumerated entity type, but `"MEDIUM"` is not declared as a valid eid/);
  // Not an argument a provider can take.
  rejects(`permit (${READ}) when { Risk::Score(context.input.document like "a*").ok };`, ok, /a provider argument must be an attribute path rooted at/);
  rejects(`permit (${READ}) when { Risk::Other(decimal("abc")).ok };`, ok, /`decimal\("abc"\)` is not a decimal Cedar accepts/);
  // A method before which a field is read, and a method on something that is not a provider.
  rejects(`permit (${READ}) when { Risk::Score(context.input.document).score.above(decimal("0.5")) };`, ok, /a field or index projection may not appear before a provider method/);
  rejects(`permit (${READ}) when { context.input.document.above(decimal("0.5")) };`, ok, /unknown method `above`/);
  // No implementation for a provider or a method the policies call; an implementation for something undeclared.
  rejects(okPolicy, {}, /provider `Risk::Score` has no implementation; register one in `providers.implementations`/);
  rejects(`permit (${READ}) when { Risk::Score(context.input.document).above(decimal("0.5")) };`, { 'Risk::Score': () => score('0.1') }, /provider `Risk::Score`: method `above` has no implementation/);
  rejects(okPolicy, { ...ok, 'Risk::Ghost': () => true }, /provider `Risk::Ghost` has an implementation but is not present in the provider declarations/);
  rejects(okPolicy, { 'Risk::Score': { evaluate: () => score('0.1'), methods: { ghost: () => true } } }, /the implementation has a method `ghost` the declarations do not declare/);
  // A provider call with no providers configured at all.
  assert.throws(() => new Engine({ policies: okPolicy, schema }), /provider `Risk::Score` is not present in the provider declarations/);
  // A call in a temporal condition is not Dogwood.
  assert.throws(() => engine(`permit (${READ}) when temporal { Risk::Score(context.input.document).ok };`, ok), DogwoodError);
});

test('provider declarations are checked as the reference checks them', () => {
  const load = (declarations: string | object) => new Engine({ policies: `permit (${READ});`, schema, providers: { declarations } });
  const provider = (outputType: object) => ({ availableProviders: { 'P::F': { argumentTypes: [], outputType } } });
  assert.doesNotThrow(() => load(provider(string)));
  assert.throws(() => load('{'), /providers\.json: /);
  assert.throws(() => load(provider({ paramType: 'entity' })), /providers\.json: provider `P::F` outputType: `entity` paramType requires `entityType`/);
  assert.throws(() => load(provider({ paramType: 'entity', entityType: 'P::Missing' })), /`P::Missing` is not declared in `entityTypes`/);
  assert.throws(() => load({ entityTypes: { 'P::E': { enum: [] } }, ...provider(string) }), /enum `P::E` has no values/);
  assert.throws(() => load({ entityTypes: { 'P::E': { enum: ['A', 'A'] } }, ...provider(string) }), /lists `A` more than once/);
  assert.throws(() => load('{ "availableProviders": {}, "availableProviders": {} }'), /providers\.json: .*more than once/);
  // A `paramType` the reference does not know is typed String there, with a deprecation warning; the same here.
  const legacy = new Engine({
    policies: `permit (${READ}) when { P::F(context.input.document) == "x" };`, schema,
    providers: { declarations: { availableProviders: { 'P::F': { argumentTypes: [{ paramType: 'text' }], outputType: { paramType: 'text' } } } }, implementations: { 'P::F': () => 'x' } },
  });
  assert.equal(legacy.warnings.length, 2);
  assert.match(legacy.warnings[0]!, /unknown paramType `text` does not match a known paramType; falling back to String/);
  assert.equal(legacy.process(read(0, 'd')).decision?.allowed, true);
});

test('the reference and this implementation print the same for the recorded provider cases', () => {
  const want = recorded();
  const byDesign: string[] = [];
  for (const c of CASES) {
    const r = compare(c, want.outputs[c.name]);
    assert.deepEqual(r.unsupported, [], `${c.name}: every script ran in the harness interpreter`);
    if (c.differsByDesign === undefined) assert.equal(r.ours, r.reference, c.name);
    else {
      // A deliberate difference is held to both sides: what the reference printed, and what we print instead.
      assert.equal(r.verdict, 'by design', `${c.name}: reference printed\n${r.reference}\nours\n${r.ours}`);
      byDesign.push(c.name);
    }
  }
  assert.deepEqual(byDesign, ['absent_context_path_with_same_named_top_level_attribute']);
});
