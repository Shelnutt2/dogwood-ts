/**
 * Regression tests for disagreements with the reference implementation that
 * differential testing found (test/differential/, docs/testing.md). Each test
 * names the rule in the reference source it was fixed against. The last test
 * checks every expectation against the reference's own answer, recorded from
 * its CLI at the pinned commit (test/fixtures/reference-agreement.json) and
 * asked again whenever the CLI is there.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DogwoodError, Engine, parseTrace, parseTraceLine, type Options } from '../src/index.ts';
import { conforms, parseSchema } from '../src/schema.ts';
import { asUnreadable } from '../src/snapshot.ts';

const schema = `
namespace Ops {
  entity Agent; entity Gateway;
  action "Approve" appliesTo { principal: [Agent], resource: [Gateway], context: { input: { invoice: String } } };
  action "Pay" appliesTo { principal: [Agent], resource: [Gateway], context: { input: { invoice: String, amount: Long } } };
}`;
const eventSchema = `
decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A) }
event <A>::response { ...inputs(A), callerPrincipal: principalType(A) }`;
const PAY = 'Ops::Action::"Pay"::request{}';
const APPROVED = 'Ops::Action::"Approve"::response{}';
const permit = (body: string) => `permit (principal, action == Ops::Action::"Pay", resource) when temporal { ${body} };`;
/** Every policy set a test loads, and whether it loaded: the last test puts them to the reference. */
const loaded: { policies: string; macros?: string; accepted: boolean }[] = [];
const load = (policies: string, extra: Partial<Options> = {}) => {
  const entry = { policies, macros: extra.macros, accepted: false };
  loaded.push(entry);
  const e = new Engine({ policies, schema, eventSchema, ...extra });
  entry.accepted = true;
  return e;
};
const rejects = (policies: string, pattern: RegExp, extra: Partial<Options> = {}) =>
  assert.throws(() => load(policies, extra), (e: unknown) => e instanceof DogwoodError && pattern.test(e.message) || assert.fail(`expected DogwoodError ${pattern}, got ${(e as Error)?.constructor?.name}: ${(e as Error)?.message}`));
const line = (ts: number, action: string, kind: string, input: string, context = input) =>
  parseTraceLine(`@${ts} scope(principal: Ops::Agent::"a", resource: Ops::Gateway::"g") request_context(input: ${context}) Ops::Action::"${action}"::${kind}(input: ${input}, callerPrincipal: Ops::Agent::"a")`);
const pay = (ts: number, context?: string) => line(ts, 'Pay', 'request', '{ invoice: "i", amount: 1 }', context);

// ---------------------------------------------------------------- macro definitions (macros/mod.rs)

test('a macro definition is checked even when nothing uses it', () => {
  const ok = permit(PAY);
  // macro-in-macro: a call inside a body, in either dialect.
  rejects(`def temporal a() { ${PAY} };\ndef temporal b() { a() };\n${ok}`, /macro/);
  rejects(`def cedar a() { true };\ndef cedar b() { a() };\n${ok}`, /macro/);
  rejects(`def temporal b() { recently(${PAY}) };\n${ok}`, /macro/);
  // A temporal block has no place in a Cedar macro.
  rejects(`def cedar a() { temporal { ${PAY} } };\n${ok}`, /temporal/);
  // A body may only mention its own parameters.
  rejects(`def cedar a(?x) { ?y };\n${ok}`, /\?y/);
  rejects(`def temporal a(?x) { formerly within 1h ?y };\n${ok}`, /\?y/);
  rejects(`def temporal a(?x) { formerly within ?w ${PAY} };\n${ok}`, /\?w/);
  // A plain identifier in a temporal body would capture whatever is in scope at the call.
  rejects(`def temporal a() { exists ($n: Long). (Ops::Action::"Pay"::request{ input.amount: $n } && $n > limit) };\n${ok}`, /limit/);
  rejects(`def temporal a() { exists (n: Long). Ops::Action::"Pay"::request{ input.amount: n } };\n${ok}`, /plain identifier `n`/);
  // Reserved names, and one name in both dialects.
  for (const name of ['formerly', 'previous', 'since', 'count', 'sum', 'tp', 'decimal', 'ip', 'true', 'in', 'where', 'for', 'let'])
    rejects(`def temporal ${name}() { ${PAY} };\n${ok}`, /reserved|expected/);
  rejects(`def cedar twice() { true };\ndef temporal twice() { ${PAY} };\n${ok}`, /twice/);
  rejects(`def temporal twice() { ${PAY} };\ndef temporal twice() { ${PAY} };\n${ok}`, /twice/);
});

test('a macro library is checked on its own, and a policy file may redefine a library macro', () => {
  rejects(permit(PAY), /macro/, { macros: `def temporal a() { ${PAY} };\ndef temporal b() { a() };` });
  // `recently` is in the default library; the file's definition wins.
  const e = load(`def temporal recently(?p) { previous within 1s ?p };\n${permit(`recently(${PAY})`)}`);
  assert.equal(e.process(pay(0)).decision?.allowed, false, 'the library definition (formerly) would allow this');
  assert.equal(e.process(pay(1)).decision?.allowed, true);
  // And across dialects: a Cedar macro may take the name of a temporal library macro.
  assert.doesNotThrow(() => load(`def cedar recently() { true };\npermit (principal, action, resource) when { recently() };`));
});

// ---------------------------------------------------------------- windows (validate.rs check_windows, grammar `interval`)

test('a window must be positive and representable, but only where it is used', () => {
  rejects(permit(`formerly within 0s ${PAY}`), /positive/);
  rejects(permit(`formerly within -5s ${PAY}`), /positive/);
  rejects(permit(`formerly within 0d ${PAY}`), /positive/);
  rejects(permit(`formerly within 9223372036854775807s ${PAY}`), /bad time interval/);
  rejects(permit(`formerly within 9223372036854775808s ${PAY}`), /bad time interval/);
  rejects(permit(`formerly within 1w ${PAY}`), /./);
  rejects(permit(`formerly within 1 ${PAY}`), /./);
  // The grammar allows a sign and any 64-bit count; validation looks at expanded conditions only.
  assert.doesNotThrow(() => load(`def temporal unused() { formerly within -5s ${PAY} };\n${permit(PAY)}`));
  assert.doesNotThrow(() => load(`def temporal unused() { formerly within -0d ${PAY} };\n${permit(PAY)}`));
  assert.doesNotThrow(() => load(`def temporal unused() { formerly within -9223372036854775808d ${PAY} };\n${permit(PAY)}`));
  rejects(`def temporal unused() { formerly within -9223372036854775809s ${PAY} };\n${permit(PAY)}`, /bad time interval/);
  rejects(`def temporal unused() { formerly within - 5s ${PAY} };\n${permit(PAY)}`, /expected an interval/);
  // The same for a window too long to count in seconds (found by the generated differential, seed 6): read, and
  // refused where a condition uses it. Only an amount outside 64 bits is refused where it is written.
  assert.doesNotThrow(() => load(`def temporal unused() { formerly within 9223372036854775807d ${PAY} };\n${permit(PAY)}`));
  assert.doesNotThrow(() => load(`def temporal unused() { formerly within 9007199254740992s ${PAY} };\n${permit(PAY)}`));
  assert.doesNotThrow(() => load(`def temporal used(?w) { ${PAY} };\n${permit('used(9223372036854775807d)')}`));
  rejects(`def temporal unused() { formerly within 9223372036854775808s ${PAY} };\n${permit(PAY)}`, /bad time interval/);
  rejects(`def temporal used() { formerly within 9223372036854775807d ${PAY} };\n${permit('used()')}`, /bad time interval/);
  rejects(`def temporal used(?w) { formerly within ?w ${PAY} };\n${permit('used(9223372036854775807d)')}`, /bad time interval/);
  rejects(`def temporal used() { formerly within -5s ${PAY} };\n${permit('used()')}`, /positive/);
  rejects(`def temporal used(?w) { formerly within ?w ${PAY} };\n${permit('used(-5s)')}`, /positive/);
});

// ---------------------------------------------------------------- predicates (event_schema/validate.rs)

test('a predicate names a field, not a group of fields', () => {
  rejects(permit('formerly within 1h Ops::Action::"Pay"::request{ input: context.input }'), /field group/);
  rejects(permit('formerly within 1h Ops::Action::"Pay"::request{ nosuch: 1 }'), /not a field/);
  assert.doesNotThrow(() => load(permit('formerly within 1h Ops::Action::"Pay"::request{ input.amount: context.input.amount }')));
});

// ---------------------------------------------------------------- temporal grammar (grammar.pest `atom`)

test('a temporal operator under another must be parenthesized', () => {
  for (const inner of [`formerly within 1h ${PAY}`, `previous within 1h ${PAY}`, `exists (n: Long). Ops::Action::"Pay"::request{ input.amount: n }`, `!${PAY}`]) {
    rejects(permit(`formerly within 1h ${inner}`), /./);
    rejects(permit(`previous within 1h ${inner}`), /./);
    rejects(permit(`${PAY} since within 1h ${inner}`), /./);
    assert.doesNotThrow(() => load(permit(`formerly within 1h (${inner})`)), inner);
    assert.doesNotThrow(() => load(permit(`${PAY} since within 1h (${inner})`)), inner);
  }
  // Negation binds tighter than `since`, and the left operand takes it.
  assert.doesNotThrow(() => load(permit(`!${PAY} since within 1h ${APPROVED}`)));
});

// ---------------------------------------------------------------- policy scope (dogwood-syntax build_scope)

test('a policy scope lists principal, action and resource at most once, in any order, each optional', () => {
  for (const scope of ['', 'principal', 'action', 'resource', 'principal, action', 'principal, resource', 'action, resource', 'resource, principal', 'resource, action, principal',
    'action == Ops::Action::"Pay", principal', 'principal, action, resource,', 'principal is Ops::Agent,', ',', 'resource is Ops::Gateway, action in [Ops::Action::"Pay"]'])
    assert.doesNotThrow(() => load(`permit (${scope});`), `(${scope})`);
  for (const scope of ['principal, principal', 'principal, action, resource, principal', 'action, action', 'resource, resource, action', ',,', 'principal,,action', 'context', 'principal action'])
    rejects(`permit (${scope});`, /./);
  // A missing element means "any".
  const e = load('permit (resource);');
  assert.equal(e.process(pay(0)).decision?.allowed, true);
});

// ---------------------------------------------------------------- trace numbers (interpreter/log_parse.rs)

test('trace integers cover exactly the signed 64-bit range; what is no number is text, as in the reference', () => {
  const at = (v: string) => parseTrace(`@1 Ops::Action::"Pay"::request(v: ${v})`)[0]!.logged.get('v');
  assert.deepEqual(at('-9223372036854775808'), { k: 'long', v: -(2n ** 63n) });
  assert.deepEqual(at('9223372036854775807'), { k: 'long', v: 2n ** 63n - 1n });
  assert.deepEqual(at('-0'), { k: 'long', v: 0n });
  assert.deepEqual(at('01'), { k: 'long', v: 1n }, 'leading zeros are accepted');
  assert.deepEqual(at('+1'), { k: 'long', v: 1n }, 'and a plus sign');
  assert.deepEqual(at('-1.5'), { k: 'decimal', v: -15000n });
  assert.deepEqual(at('-0.5'), { k: 'decimal', v: -5000n }, 'the sign is not lost on a zero integer part');
  assert.deepEqual(at('-922337203685477.5808'), { k: 'decimal', v: -(2n ** 63n) });
  // The reference reads anything that is not a number as a bare string (`- 1` is the text "- 1", and so is an
  // integer outside the 64-bit range). The reader is a port of its `log_parse.rs` (src/trace.ts) and does the same;
  // test/reference-differential.ts holds it to the reference on 59 spellings of one line.
  for (const v of ['9223372036854775808', '-9223372036854775809', '1'.repeat(400), '- 1', '--1', '1 .5', '1. 5', '1 . 5', '1e3', '0x10', '1_000']) assert.equal(at(v), v, v);
  // Text shaped like a decimal that Cedar does not accept is kept as what it is: it conforms to no type.
  for (const v of ['922337203685477.5808', '1.', '.5', '1.23456']) assert.equal(asUnreadable(at(v)!)?.text, v, v);
});

// ---------------------------------------------------------------- decision flow (api.rs observe, then decide_at)

test('a decision event whose request is refused is still history', () => {
  // The event itself conforms to the event schema, so it is observed; the request it carries does not
  // conform to the action (its context lacks `amount`), so it is denied. The attempt must still count.
  const policies = `${permit(`previous within 1h ${PAY}`)}`;
  for (const onPolicyError of ['deny', 'skip'] as const) {
    const e = load(policies, { onPolicyError });
    const refused = e.process(pay(0, '{ invoice: "i" }'));
    assert.equal(refused.recorded, true, 'recorded');
    assert.equal(refused.decision?.allowed, false);
    assert.match(refused.decision?.errors[0] ?? '', /context/);
    assert.equal(e.process(pay(1)).decision?.allowed, true, 'the refused attempt is the previous event');
  }
  // An event that does not conform to the event schema is not history.
  const e = load(policies);
  const bad = pay(0);
  bad.logged.delete('callerPrincipal');
  assert.equal(e.process(bad).recorded, false);
  assert.equal(e.process(pay(1)).decision?.allowed, false, 'nothing came before');
});

// ---------------------------------------------------------------- Cedar schemas (cedar-policy's schema parser)

const A = 'appliesTo { principal: [E], resource: [E], context: { } };';
const aliasChain = (n: number, step: (prev: string) => string, use: (last: string) => string) => {
  let text = 'type T0 = Long;';
  for (let i = 1; i <= n; i++) text += ` type T${i} = ${step(`T${i - 1}`)};`;
  return `${text} entity E; action "a" appliesTo { principal: [E], resource: [E], context: ${use(`T${n}`)} };`;
};
/** [name, schema, whether it is a valid schema]. The last test confirms each verdict with the reference. */
const SCHEMAS: [string, string, boolean][] = [
  // A name used as a type must be declared: in its own namespace, else in the root one.
  ['undeclared context attribute type', 'entity E; action "a" appliesTo { principal: [E], resource: [E], context: { m: Nope } };', false],
  ['a type named like an Object.prototype property', 'entity E; action "a" appliesTo { principal: [E], resource: [E], context: { m: valueOf } };', false],
  ['undeclared qualified type in a set', 'entity E; action "a" appliesTo { principal: [E], resource: [E], context: { m: Set<Nope::X> } };', false],
  ['undeclared principal type', 'entity E; action "a" appliesTo { principal: [Nope], resource: [E], context: { } };', false],
  ['undeclared entity attribute type', `entity E { a: Nope }; action "a" ${A}`, false],
  ['undeclared tag type', `entity E tags Nope; action "a" ${A}`, false],
  ['undeclared type in an unused alias', `type T = Nope; entity E; action "a" ${A}`, false],
  ['undeclared parent entity type', `entity E in [Nope]; action "a" ${A}`, false],
  ['a common type as a parent', `type T = Long; entity E in [T]; action "a" ${A}`, false],
  ['a common type as a principal', 'type T = Long; entity E; action "a" appliesTo { principal: [T], resource: [E], context: { } };', false],
  ['an unqualified name from another namespace', `namespace M { entity X; } namespace N { entity E { x: X }; action "a" ${A} }`, false],
  ['a name relative to the enclosing namespace', `namespace N::M { entity X; } namespace N { entity E { x: M::X }; action "a" ${A} }`, false],
  ['a root entity type used unqualified in a namespace', 'entity G; namespace N { entity E in [G] { g: G, h: Set<G> }; action "a" appliesTo { principal: [G], resource: [E], context: { x: G } }; }', true],
  ['qualified names across namespaces', 'namespace M { entity X; type T = { a: Long }; } namespace N { entity E { x: M::X, t: M::T }; action "a" appliesTo { principal: [M::X], resource: [E], context: M::T }; }', true],
  ['__cedar:: built-ins', `entity E { a: __cedar::Long, b: __cedar::String, c: __cedar::ipaddr }; action "a" ${A}`, true],
  ['forward references', `entity E { f: F, t: T }; entity F; type T = Set<F>; action "a" ${A}`, true],
  ['an enumerated entity type as an attribute and a principal', 'entity Color enum ["r", "g"]; entity E { c: Color }; action "a" appliesTo { principal: [Color], resource: [E] };', true],
  ['a common type and an entity type with one name', `type T = Long; entity T; entity E { x: T }; action "a" ${A}`, true],
  // The context.
  ['context is an alias of a record', 'type Ctx = { a: Long }; entity E; action "a" appliesTo { principal: [E], resource: [E], context: Ctx };', true],
  ['context is an undeclared name', 'entity E; action "a" appliesTo { principal: [E], resource: [E], context: Ctx };', false],
  ['context is not a record', 'entity E; action "a" appliesTo { principal: [E], resource: [E], context: Long };', false],
  ['context is an alias of a non-record', 'type T = Long; entity E; action "a" appliesTo { principal: [E], resource: [E], context: T };', false],
  ['context is an entity type', 'entity E; action "a" appliesTo { principal: [E], resource: [E], context: E };', false],
  // Recursive and oversized types.
  ['an alias of itself', `type T = T; entity E; action "a" ${A}`, false],
  ['an alias of itself, used', 'type T = T; entity E; action "a" appliesTo { principal: [E], resource: [E], context: { m: T } };', false],
  ['a record that contains itself', 'type O = { next?: O }; entity E; action "a" appliesTo { principal: [E], resource: [E], context: { input: O } };', false],
  ['a record that contains itself, unused', `type O = { next?: O }; entity E; action "a" ${A}`, false],
  ['mutually recursive aliases', `type A = Set<B>; type B = { a: A }; entity E; action "a" ${A}`, false],
  ['a chain of 60 plain aliases', aliasChain(60, (p) => p, (t) => `{ input: { v: ${t} } }`), true],
  ['a chain of 100 plain aliases', aliasChain(100, (p) => p, (t) => `{ input: { v: ${t} } }`), false],
  ['a chain of 100 plain aliases to the context', `type T0 = { a: Long };${Array.from({ length: 100 }, (_, i) => ` type T${i + 1} = T${i};`).join('')} entity E; action "a" appliesTo { principal: [E], resource: [E], context: T100 };`, false],
  ['records 61 deep through aliases', aliasChain(61, (p) => `{ a: ${p} }`, (t) => `{ input: { v: ${t} } }`), true],
  ['records 65 deep through aliases', aliasChain(65, (p) => `{ a: ${p} }`, (t) => `{ input: { v: ${t} } }`), false],
  ['a record fan-out of 2^12', aliasChain(12, (p) => `{ a: ${p}, b: ${p} }`, (t) => `{ input: { v: ${t} } }`), true],
  ['a record fan-out of 2^13', aliasChain(13, (p) => `{ a: ${p}, b: ${p} }`, (t) => `{ input: { v: ${t} } }`), false],
  ['a record fan-out of 2^40', aliasChain(40, (p) => `{ a: ${p}, b: ${p} }`, (t) => `{ input: { v: ${t} } }`), false],
  // Declarations.
  ['an entity type declared twice', `entity E; entity E; action "a" ${A}`, false],
  ['an entity type twice in one declaration', `entity E, E; action "a" ${A}`, false],
  ['a common type declared twice', `type T = Long; type T = String; entity E; action "a" ${A}`, false],
  ['an action declared twice', `entity E; action "a" ${A} action "a" ${A}`, false],
  ['an action twice in one declaration', `entity E; action "a", "a" ${A}`, false],
  ['a namespace opened twice', 'namespace N { entity E; } namespace N { entity F; action "a" appliesTo { principal: [E], resource: [F] }; }', false],
  ['a namespace inside a namespace', `namespace N { namespace M { entity E; action "a" ${A} } }`, false],
  ['a namespaced entity type shadowing a root one', 'entity G; namespace N { entity G; entity E; action "a" appliesTo { principal: [E], resource: [E] }; }', false],
  ['a namespaced common type shadowing a root one', `type T = Long; namespace N { type T = String; entity E; action "a" ${A} }`, false],
  ['a namespaced entity type shadowing a root common type', `type G = Long; namespace N { entity G; entity E; action "a" ${A} }`, false],
  ['a namespaced action shadowing a root one', `entity E; action "a" ${A} namespace N { action "a" appliesTo { principal: [E], resource: [E] }; }`, false],
  ...['Bool', 'Boolean', 'Entity', 'Extension', 'Long', 'Record', 'Set', 'String'].map((n): [string, string, boolean] => [`a common type named ${n}`, `type ${n} = { a: __cedar::String }; entity E; action "a" ${A}`, false]),
  ['a common type named ipaddr', `type ipaddr = String; entity E { a: ipaddr }; action "a" ${A}`, true],
  ['an entity type named Long', `entity Long; entity E; action "a" ${A}`, true],
  // appliesTo.
  ['an empty principal list', 'entity E; action "a" appliesTo { principal: [], resource: [E], context: {} };', false],
  ['an empty resource list', 'entity E; action "a" appliesTo { principal: [E], resource: [], context: {} };', false],
  ['no principal', 'entity E; action "a" appliesTo { resource: [E], context: {} };', false],
  ['no resource', 'entity E; action "a" appliesTo { principal: [E] };', false],
  ['no context', 'entity E; action "a" appliesTo { principal: [E], resource: [E] };', true],
  ['principal twice', 'entity E; action "a" appliesTo { principal: [E], principal: [E], resource: [E] };', false],
  ['an unknown appliesTo key', 'entity E; action "a" appliesTo { principal: [E], resource: [E], nope: {} };', false],
  ['a trailing comma', 'entity E; action "a" appliesTo { principal: [E], resource: [E], };', true],
  ['types without brackets', 'entity E; action "a" appliesTo { principal: E, resource: E };', true],
  ['an action that applies to nothing, beside one that does', `entity E; action "a"; action "b" ${A}`, true],
  // The action hierarchy.
  ['an undeclared parent action', `entity E; action "a" in ["nope"] ${A}`, false],
  ['an action in itself', `entity E; action "a" in ["a"] ${A}`, false],
  ['a cycle of two actions', `entity E; action "a" in ["b"] ${A} action "b" in ["a"] ${A}`, false],
  ['a declared parent action, before and after', `entity E; action "a" in ["g"] ${A} action "g"; action "b" in [Action::"g", "a"] ${A}`, true],
  ['a parent action in another namespace', 'namespace M { action "g"; } namespace N { entity E; action "a" in [M::Action::"g"] appliesTo { principal: [E], resource: [E] }; }', true],
  ['an entity hierarchy with a cycle', `entity E in [F]; entity F in [E]; action "a" ${A}`, true],
  // `Action` as a type name: the type of a namespace's actions, once the namespace declares one.
  ['Action as the type of a context attribute', 'namespace N { entity E; action a appliesTo { principal: E, resource: E, context: { x: Action } }; }', true],
  ['a qualified Action type', 'namespace N { entity E; action a appliesTo { principal: E, resource: E, context: { x: N::Action } }; }', true],
  ['Action as the type of an entity attribute', 'namespace N { entity E { act: Action }; action a appliesTo { principal: E, resource: E }; }', true],
  ['Action behind a common type', 'namespace N { type T = Action; entity E { act: T }; action a appliesTo { principal: E, resource: E }; }', true],
  ['Action in a namespace that declares no action', 'namespace M { entity F { act: Action }; } namespace N { entity E; action a appliesTo { principal: E, resource: E }; }', false],
  ['another namespace\'s Action', 'namespace M { entity F { act: N::Action }; } namespace N { entity E; action a appliesTo { principal: E, resource: E }; }', true],
  ['Action with no namespace', 'entity E { act: Action }; action a appliesTo { principal: E, resource: E };', true],
  ['Action as a principal type', 'namespace N { entity E; action a appliesTo { principal: Action, resource: E }; }', false],
  ['Action as a parent type', 'namespace N { entity E in [Action]; action a appliesTo { principal: E, resource: E }; }', false],
  ['a set of actions', 'namespace N { entity E { acts: Set<Action> }; action a appliesTo { principal: E, resource: E }; }', true],
  ['an entity type named Action', 'namespace N { entity Action; entity E; action a appliesTo { principal: E, resource: E }; }', false],
  // Enumerated entity types.
  ['an enumerated entity type with no ids', `entity C enum []; entity E; action "a" ${A}`, false],
];

test('Cedar schema declarations are checked as cedar-policy checks them', () => {
  for (const [name, text, valid] of SCHEMAS) {
    let error: unknown;
    // Through the engine: the reference refuses some schemas where it derives the event schema from them.
    try { new Engine({ schema: text, policies: 'permit (principal, action, resource);' }); } catch (e) { error = e; }
    if (error !== undefined) assert.ok(error instanceof DogwoodError, `${name}: ${(error as Error).constructor.name}: ${(error as Error).message}`);
    assert.equal(error === undefined, valid, `${name}: ${valid ? `rejected (${(error as Error)?.message})` : 'accepted'}\n${text}`);
  }
});

test('a name means the entity type in its own namespace before the root one, in appliesTo and in values', () => {
  const s = parseSchema('entity G; namespace N { entity E; action "a" appliesTo { principal: [G, E], resource: [E], context: { x: G, y: E } }; }');
  const a = s.actions.get('N::Action::"a"')!;
  assert.deepEqual(a.principals, ['G', 'N::E']);
  assert.deepEqual(a.resources, ['N::E']);
  const ctx = (a.context as { attrs: Map<string, { type: Parameters<typeof conforms>[1] }> }).attrs;
  assert.equal(conforms(s, ctx.get('x')!.type, { k: 'entity', type: 'G', id: '1' }), true);
  assert.equal(conforms(s, ctx.get('x')!.type, { k: 'entity', type: 'N::G', id: '1' }), false, 'there is no N::G');
  assert.equal(conforms(s, ctx.get('y')!.type, { k: 'entity', type: 'N::E', id: '1' }), true);
  assert.equal(conforms(s, ctx.get('y')!.type, { k: 'entity', type: 'E', id: '1' }), false, 'E means N::E here');
});

test('a type name is a common type, then an entity type, then a built-in', () => {
  // Found by the differential generator: with `entity Long;` declared, the reference reads `n: Long` as the entity type.
  const s = parseSchema('namespace N { entity Long; type ipaddr = String; entity E; action "a" appliesTo { principal: [E], resource: [E], context: { n: Long, i: ipaddr, c: __cedar::Long, d: decimal, s: Set<Long> } }; }');
  const ctx = (s.actions.get('N::Action::"a"')!.context as { attrs: Map<string, { type: Parameters<typeof conforms>[1] }> }).attrs;
  const one = { k: 'long', v: 1n } as const, ent = { k: 'entity', type: 'N::Long', id: 'x' } as const;
  assert.equal(conforms(s, ctx.get('n')!.type, ent), true, 'Long is the entity type N::Long');
  assert.equal(conforms(s, ctx.get('n')!.type, one), false);
  assert.equal(conforms(s, ctx.get('s')!.type, { k: 'set', items: [ent] }), true);
  assert.equal(conforms(s, ctx.get('i')!.type, 'text'), true, 'ipaddr is the common type, a String');
  assert.equal(conforms(s, ctx.get('c')!.type, one), true, '__cedar::Long is always the built-in');
  assert.equal(conforms(s, ctx.get('c')!.type, ent), false);
  assert.equal(conforms(s, ctx.get('d')!.type, { k: 'decimal', v: 10000n }), true);
  assert.throws(() => parseSchema('entity E { a: __cedar::Nope }; action "a";'), DogwoodError);
});

// ---------------------------------------------------------------- entity data

const ENTITY_SCHEMA = `namespace Ops {
  entity Org;
  entity Team in [Org, Team];
  entity Tier enum ["gold", "silver"];
  entity Agent in [Team] { name: String, level?: Long, tier?: Tier, tags?: Set<String>, boss?: Agent, meta?: { a: Long, b?: String } };
  entity Gateway;
  action "Pay" appliesTo { principal: [Agent], resource: [Gateway], context: { input: { amount: Long } } };
}`;
const ANN = 'Ops::Agent::"a": { name: "ann" }';
/** Name, the `entities(...)` envelope of a request by Agent "a" on Gateway "g", and whether `permit (principal, action, resource);` allows it. */
const ENTITY_DATA: [string, string, boolean][] = [
  ['conforming, with a parent', 'Ops::Agent::"a": { name: "ann", level: 3 } in [Ops::Team::"t"]', true],
  ['no entity data at all', '', true],
  ['an optional attribute absent', ANN, true],
  ['an attribute of the wrong type', 'Ops::Agent::"a": { name: 5 }', false],
  ['a required attribute missing', 'Ops::Agent::"a": { level: 3 }', false],
  ['an attribute the type does not declare', 'Ops::Agent::"a": { name: "ann", extra: 1 }', false],
  ['an entity of an undeclared type', `${ANN}, Ops::Ghost::"x": {}`, false],
  ['a parent of a type it may not be in', `${ANN} in [Ops::Gateway::"g"]`, false],
  ['a parent of a type it may be in through its parents', `${ANN} in [Ops::Org::"o"]`, true],
  ['a parent of an undeclared type', `${ANN} in [Ops::Ghost::"o"]`, false],
  ['another entity, not in the request, that does not conform', `${ANN}, Ops::Agent::"zed": { name: 1 }`, false],
  ['the resource with an attribute it does not declare', 'Ops::Gateway::"g": { x: 1 }', false],
  ['an enumerated entity as an attribute', 'Ops::Agent::"a": { name: "ann", tier: Ops::Tier::"gold" }', true],
  ['an enumerated entity with an undeclared id as an attribute', 'Ops::Agent::"a": { name: "ann", tier: Ops::Tier::"lead" }', false],
  ['an enumerated entity, supplied', `${ANN}, Ops::Tier::"gold": {}`, true],
  ['an enumerated entity with an undeclared id, supplied', `${ANN}, Ops::Tier::"lead": {}`, false],
  ['an enumerated entity with an attribute', `${ANN}, Ops::Tier::"gold": { x: 1 }`, false],
  ['an enumerated entity with a parent', `${ANN}, Ops::Tier::"gold": {} in [Ops::Team::"t"]`, false],
  ['an entity attribute of the wrong entity type', 'Ops::Agent::"a": { name: "ann", boss: Ops::Team::"t" }', false],
  ['an entity attribute of the right entity type', 'Ops::Agent::"a": { name: "ann", boss: Ops::Agent::"b" }', true],
  ['a set with an element of the wrong type', 'Ops::Agent::"a": { name: "ann", tags: ["x", 1] }', false],
  ['an empty set', 'Ops::Agent::"a": { name: "ann", tags: [] }', true],
  ['a nested record missing a required attribute', 'Ops::Agent::"a": { name: "ann", meta: { b: "x" } }', false],
  ['a nested record with an undeclared attribute', 'Ops::Agent::"a": { name: "ann", meta: { a: 1, c: 2 } }', false],
  ['a nested record that conforms', 'Ops::Agent::"a": { name: "ann", meta: { a: 1 } }', true],
  ['data for a declared action (ignored)', `${ANN}, Ops::Action::"Pay": {}`, true],
  ['data for an undeclared action', `${ANN}, Ops::Action::"Nope": {}`, false],
  ['two entities that are each other\'s parent', `${ANN}, Ops::Team::"t": {} in [Ops::Team::"u"], Ops::Team::"u": {} in [Ops::Team::"t"]`, false],
  ['an entity that is its own parent', `${ANN}, Ops::Team::"t": {} in [Ops::Team::"t"]`, false],
  ['a parent that is an enumerated entity with an undeclared id', `${ANN} in [Ops::Tier::"lead"]`, false],
];
const entityLine = (envelope: string, ts = 20, id = 'r1') =>
  `@${ts} scope(principal: Ops::Agent::"a", resource: Ops::Gateway::"g") ${envelope ? `entities(${envelope}) ` : ''}request_context(input: { amount: 5 }) Ops::Action::"Pay"::request(input: { amount: 5 }, callerPrincipal: Ops::Agent::"a", callerResource: Ops::Gateway::"g", requestId: "${id}", sessionId: "s1")`;

test('entity data that does not conform to the schema fails the decision, in both error modes, and the attempt is still history', () => {
  // Found by the differential generator. The reference gives Cedar the entity store with the schema, and Cedar
  // refuses a store that does not match it; this engine used to evaluate the policies against the data as given.
  for (const onPolicyError of ['deny', 'skip'] as const) {
    for (const [name, envelope, allowed] of ENTITY_DATA) {
      const engine = new Engine({ policies: 'permit (principal, action, resource);', schema: ENTITY_SCHEMA, onPolicyError });
      const out = engine.process(parseTraceLine(entityLine(envelope)));
      assert.equal(out.recorded, true, name);
      assert.equal(out.decision?.allowed, allowed, name);
      assert.equal(out.decision!.errors.length, allowed ? 0 : 1, name);
      if (!allowed) assert.match(out.decision!.errors[0]!, /^entity conformance: /, name);
      if (!allowed) assert.deepEqual(out.decision!.rules, [], name);
    }
  }
  // The refused request is an attempt, and later requests see it.
  const engine = new Engine({
    policies: 'forbid (principal, action, resource) when temporal { previous within 1h Ops::Action::"Pay"::request{} };\npermit (principal, action, resource);',
    schema: ENTITY_SCHEMA,
  });
  assert.equal(engine.process(parseTraceLine(entityLine('Ops::Agent::"a": { name: 5 }', 10, 'r1'))).decision?.allowed, false);
  const second = engine.process(parseTraceLine(entityLine(ANN, 20, 'r2')));
  assert.deepEqual([second.decision?.allowed, second.decision?.rules], [false, [0]], 'the refused request is in history');
  // One entity may not be listed twice in a trace line (the reference refuses the line too).
  assert.throws(() => parseTraceLine(entityLine(`${ANN}, ${ANN}`)), DogwoodError);
});

// ---------------------------------------------------------------- trace lines

const T_SCOPE = 'scope(principal: Ops::Agent::"a", resource: Ops::Gateway::"g")';
const T_CONTEXT = 'request_context(input: { amount: 5 })';
const T_HEAD = 'Ops::Action::"Pay"::request';
const T_LOGGED = '(input: { amount: 5 }, callerPrincipal: Ops::Agent::"a", callerResource: Ops::Gateway::"g", requestId: "r1", sessionId: "s1")';
/**
 * Trace lines for ENTITY_SCHEMA under `permit (principal, action, resource);`.
 *  - `read`: both parsers read the line and the request is allowed.
 *  - `unsafe`: this parser refuses the line, and the reference does not allow the request (it cannot parse the
 *    line, or reads something else in it and denies). Found by mutating trace lines: the shared lexer used to
 *    skip the white space or the quotes and read the line the author seemed to mean, which the reference does not.
 *  - `strict`: this parser refuses the line although the reference reads it and allows the request. Deliberate (README).
 */
/**
 * `read`: both allow the request. `unsafe`: the reference does not allow it, and neither do we.
 * `strict`: the reference allows it and we refuse it by design (README, "Timestamps are exact to 2^53 - 1 seconds").
 */
const TRACE_LINES: [string, string, 'read' | 'unsafe' | 'strict'][] = [
  ['the plain line', `@20 ${T_SCOPE} ${T_CONTEXT} ${T_HEAD}${T_LOGGED}`, 'read'],
  ['a tab after the timestamp and between the parts', `@20\t${T_SCOPE}\t${T_CONTEXT}\t${T_HEAD}${T_LOGGED}`, 'read'],
  ['spaces around the kind', `@20 ${T_SCOPE} ${T_CONTEXT} Ops::Action::"Pay" :: request ${T_LOGGED}`, 'read'],
  ['a quoted name inside a record', `@20 ${T_SCOPE} request_context(input: { "amount": 5 }) ${T_HEAD}${T_LOGGED}`, 'read'],
  ['a trailing comma in a record and in a group', `@20 ${T_SCOPE} request_context(input: { amount: 5, },) ${T_HEAD}${T_LOGGED}`, 'read'],
  ['a space inside the principal\'s uid', `@20 scope(principal: Ops ::Agent::"a", resource: Ops::Gateway::"g") ${T_CONTEXT} ${T_HEAD}${T_LOGGED}`, 'unsafe'],
  ['a space before the id of a uid', `@20 scope(principal: Ops::Agent:: "a", resource: Ops::Gateway::"g") ${T_CONTEXT} ${T_HEAD}${T_LOGGED}`, 'unsafe'],
  ['a tab inside a logged uid', `@20 ${T_SCOPE} ${T_CONTEXT} ${T_HEAD}(input: { amount: 5 }, callerPrincipal: Ops::Agent\t::"a", callerResource: Ops::Gateway::"g", requestId: "r1", sessionId: "s1")`, 'unsafe'],
  ['a space inside the action\'s namespace', `@20 ${T_SCOPE} ${T_CONTEXT} Ops ::Action::"Pay"::request${T_LOGGED}`, 'unsafe'],
  ['a space before the action id', `@20 ${T_SCOPE} ${T_CONTEXT} Ops::Action ::"Pay"::request${T_LOGGED}`, 'unsafe'],
  ['a space inside an entity key of the entities envelope', `@20 ${T_SCOPE} entities(Ops::Agent ::"a": { name: "ann" }) ${T_CONTEXT} ${T_HEAD}${T_LOGGED}`, 'unsafe'],
  ['a space after `scope`', `@20 scope (principal: Ops::Agent::"a", resource: Ops::Gateway::"g") ${T_CONTEXT} ${T_HEAD}${T_LOGGED}`, 'unsafe'],
  ['a space after `entities`', `@20 ${T_SCOPE} entities (Ops::Agent::"a": { name: "ann" }) ${T_CONTEXT} ${T_HEAD}${T_LOGGED}`, 'unsafe'],
  ['a space after `request_context`', `@20 ${T_SCOPE} request_context (input: { amount: 5 }) ${T_HEAD}${T_LOGGED}`, 'unsafe'],
  ['a quoted group name in the request context', `@20 ${T_SCOPE} request_context("input": { amount: 5 }) ${T_HEAD}${T_LOGGED}`, 'unsafe'],
  ['a quoted field name in the logged record', `@20 ${T_SCOPE} ${T_CONTEXT} ${T_HEAD}("input": { amount: 5 }, callerPrincipal: Ops::Agent::"a", callerResource: Ops::Gateway::"g", requestId: "r1", sessionId: "s1")`, 'unsafe'],
  ['a quoted name in the scope', `@20 scope("principal": Ops::Agent::"a", resource: Ops::Gateway::"g") ${T_CONTEXT} ${T_HEAD}${T_LOGGED}`, 'unsafe'],
  ['a byte-order mark after a number', `@20 ${T_SCOPE} request_context(input: { amount: 5\ufeff }) ${T_HEAD}${T_LOGGED}`, 'unsafe'],
  ['a comment after a number', `@20 ${T_SCOPE} request_context(input: { amount: 5 // five\n }) ${T_HEAD}${T_LOGGED}`, 'unsafe'],
  ['a timestamp past 64 bits', `@9223372036854775808 ${T_SCOPE} ${T_CONTEXT} ${T_HEAD}${T_LOGGED}`, 'unsafe'],
  ['a timestamp with a fraction', `@1.0 ${T_SCOPE} ${T_CONTEXT} ${T_HEAD}${T_LOGGED}`, 'unsafe'],
  ['a timestamp a number cannot hold exactly', `@9007199254740992 ${T_SCOPE} ${T_CONTEXT} ${T_HEAD}${T_LOGGED}`, 'strict'],
  ['a timestamp with a plus sign', `@+20 ${T_SCOPE} ${T_CONTEXT} ${T_HEAD}${T_LOGGED}`, 'read'],
  ['a comment after the event', `@20 ${T_SCOPE} ${T_CONTEXT} ${T_HEAD}${T_LOGGED} // done`, 'read'],
  ['text after the event', `@20 ${T_SCOPE} ${T_CONTEXT} ${T_HEAD}${T_LOGGED} done`, 'read'],
  ['a no-break space after a number', `@20 ${T_SCOPE} request_context(input: { amount: 5\u00a0 }) ${T_HEAD}${T_LOGGED}`, 'read'],
  ['a space in a constructor call, which the reference reads as a string', `@20 ${T_SCOPE} entities(Ops::Agent::"a": { name: "ann", tags: [ip ("10.0.0.1")] }) ${T_CONTEXT} ${T_HEAD}${T_LOGGED}`, 'read'],
  ['a vertical tab between the parts', `@20 ${T_SCOPE}\v${T_CONTEXT} ${T_HEAD}${T_LOGGED}`, 'read'],
  ['an empty item in a record', `@20 ${T_SCOPE} request_context(input: { , amount: 5 }) ${T_HEAD}${T_LOGGED}`, 'read'],
  ['a plus sign on a number', `@20 ${T_SCOPE} request_context(input: { amount: +5 }) ${T_HEAD}(input: { amount: +5 }, callerPrincipal: Ops::Agent::"a", callerResource: Ops::Gateway::"g", requestId: "r1", sessionId: "s1")`, 'read'],
];

test('a trace line is read as the reference reads it, or refused', () => {
  const wrong: string[] = [];
  for (const [name, line, expected] of TRACE_LINES) {
    let allowed = false, why = '';
    try {
      const engine = new Engine({ policies: 'permit (principal, action, resource);', schema: ENTITY_SCHEMA });
      const out = engine.process(parseTraceLine(line));
      allowed = out.decision?.allowed === true;
      why = out.reason ?? out.decision?.errors.join('; ') ?? '';
    } catch (e) { if (!(e instanceof DogwoodError)) throw e; why = e.message; }
    if (allowed !== (expected === 'read')) wrong.push(`${name} (${expected}): ${allowed ? 'allowed' : `not allowed: ${why}`}`);
  }
  assert.deepEqual(wrong, []);
});

// ---------------------------------------------------------------- event schemas (event_schema/grammar.pest, conformance.rs)

const ES_SCHEMA = `namespace Ops {
  entity Agent; entity Gateway;
  type Numbers = Set<Long>;
  action "Pay" appliesTo { principal: [Agent], resource: [Gateway], context: { input: { amount: Long } } };
}`;
const es = (fields: string, binder = 'A') => `decision event <${binder}>::request { ...inputs(${binder}), ${fields} }`;
/**
 * A field type that names nothing the schema declares loads, and the field then holds any value: as in the
 * reference (`namedFieldType`, shared by the validator and the run-time check).
 */
const EVENT_SCHEMAS: [name: string, text: string, expected: 'valid' | 'invalid'][] = [
  ['the usual fields', es('callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String'), 'valid'],
  ['a binder of another name, used throughout', es('callerPrincipal: principalType(Act)', 'Act'), 'valid'],
  ['a spread that names another binder', 'decision event <A>::request { ...inputs(B) }', 'invalid'],
  ['a selector type that names another binder', es('callerPrincipal: principalType(B)'), 'invalid'],
  ['a spread selector used as a field type', es('x: inputs(A)'), 'invalid'],
  ['a Set written as a field type', es('tags: Set<String>'), 'invalid'],
  ['a pin on a record group', es('pin g: { a: String } = context.input'), 'invalid'],
  ['a pin on the whole context', es('pin s: String = context'), 'invalid'],
  ['a pin on the principal', es('pin p: principalType(A) = principal'), 'valid'],
  ['a pin with no reference', es('pin s: String'), 'invalid'],
  ['a reference with no pin', es('s: String = context.input.amount'), 'invalid'],
  ['a window cap that is not a number', `max_window = "5" h\n${es('s: String')}`, 'invalid'],
  ['a window cap of zero', `max_window = 0s\n${es('s: String')}`, 'invalid'],
  ['a window cap declared twice', `max_window = 1h\nmax_window = 2h\n${es('s: String')}`, 'invalid'],
  ['an event kind declared twice', `${es('s: String')}\n${es('t: String')}`, 'invalid'],
  ['Boolean for Bool', es('flag: Boolean'), 'valid'],
  ['an entity type of the action\'s namespace, unqualified', es('who: Agent'), 'valid'],
  ['an entity type, qualified', es('who: Ops::Agent'), 'valid'],
  ['a common type, which is not followed: any value', es('xs: Ops::Numbers'), 'valid'],
  ['a type that names nothing', es('x: NoSuchType'), 'valid'],
  ['a selector name with no argument, which is then only a name', es('x: principalType'), 'valid'],
  ['Action, which is not an entity type', es('x: Action'), 'valid'],
  ['a built-in under Cedar\'s reserved namespace', es('x: __cedar::Long'), 'valid'],
  ['Set with no element type', es('x: Set'), 'valid'],
];

test('an event schema is read by the reference\'s grammar; a field type that names nothing holds any value', () => {
  for (const [name, text, expected] of EVENT_SCHEMAS) {
    let error: unknown;
    try { new Engine({ schema: ES_SCHEMA, eventSchema: text, policies: 'permit (principal, action, resource);' }); } catch (e) { error = e; }
    if (error !== undefined) assert.ok(error instanceof DogwoodError, `${name}: ${(error as Error).constructor.name}: ${(error as Error).message}`);
    assert.equal(error === undefined, expected === 'valid', `${name}: ${expected === 'valid' ? `rejected (${(error as Error)?.message})` : 'accepted'}\n${text}`);
  }
});

/** One trace replayed against one policy set: each line with whether its request is allowed. */
interface Replay { name: string; schema: string; eventSchema?: string; policies: string; lines: [line: string, allowed: boolean][] }
const fz = (ns: string, extra: string) =>
  `scope(principal: Fz::User::"u", resource: ${ns}::Doc::"d") request_context(input: { n: 1 }) ${ns}::Action::"go"::request(input: { n: 1 }, callerPrincipal: Fz::User::"u", callerResource: ${ns}::Doc::"d", requestId: "q", ${extra})`;
const act = (x: string, entities = '') =>
  `scope(principal: N::U::"u", resource: N::R::"r") ${entities}request_context(input: { x: ${x} }) N::Action::"go"::request(input: { x: ${x} }, callerPrincipal: N::U::"u", callerResource: N::R::"r", requestId: "q", sessionId: "s")`;
const flat = (logged: string) =>
  `scope(principal: N::U::"u", resource: N::R::"r") request_context(input: 5) N::Action::"go"::request(${logged}callerPrincipal: N::U::"u", callerResource: N::R::"r", requestId: "q")`;
const REPLAYS: Replay[] = [
  {
    // conformance.rs `CType::from_text`: a built-in by its name whatever the schema declares under it, then an
    // entity type, looked for in the action's namespace before the name as written.
    name: 'named event field types',
    schema: `entity Root;
namespace Fz {
  entity User, Doc;
  entity Long;
  action "go" appliesTo { principal: User, resource: Doc, context: { input: { n: __cedar::Long } } };
}
namespace Gz {
  entity Doc;
  action "go" appliesTo { principal: Fz::User, resource: Doc, context: { input: { n: Long } } };
}`,
    eventSchema: `decision event <A>::request {
  ...inputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A),
  who: Fz::User, doc: Doc, root: Root, flag: Boolean, count: Long, requestId: String,
}`,
    policies: 'permit (principal, action, resource) when { context.input.n >= 0 };',
    lines: [
      [fz('Fz', 'who: Fz::User::"a"'), true],
      [fz('Fz', 'who: Root::"a"'), false],
      [fz('Gz', 'who: Fz::User::"a"'), true],
      [fz('Fz', 'root: Root::"a"'), true],
      [fz('Gz', 'root: Root::"a"'), true],
      [fz('Gz', 'root: Fz::User::"a"'), false],
      [fz('Fz', 'doc: Fz::Doc::"a"'), true],
      [fz('Fz', 'doc: Gz::Doc::"a"'), false],
      [fz('Gz', 'doc: Gz::Doc::"a"'), true],
      [fz('Gz', 'doc: Fz::Doc::"a"'), false],
      [fz('Fz', 'flag: true'), true],
      [fz('Fz', 'flag: 1'), false],
      [fz('Fz', 'count: 1'), true],
      [fz('Fz', 'count: Fz::Long::"x"'), false],
      [fz('Gz', 'count: 1'), true],
    ],
  },
  {
    name: 'values of an Action type',
    schema: `namespace N {
  entity U { fav?: Action };
  entity R;
  action "go" appliesTo { principal: U, resource: R, context: { input: { x: Action, y?: Set<Action> } } };
  action "other" appliesTo { principal: U, resource: R, context: { input: { x: Action } } };
}`,
    policies: 'permit (principal, action, resource) when { context.input.x == N::Action::"go" };',
    lines: [
      [act('N::Action::"go"'), true],
      [act('N::Action::"other"'), false],
      [act('N::Action::"nosuch"'), false],
      [act('M::Action::"go"'), false],
      [act('N::U::"u"'), false],
      [act('N::Action::"go"', 'entities(N::U::"u": { fav: N::Action::"nosuch" }) '), false],
      [act('N::Action::"go"', 'entities(N::U::"u": { fav: N::Action::"other" }) '), true],
    ],
  },
  {
    // derive.rs `context_subrecord`: only a record is spread. An `input` or `output` of another type gives the
    // event no field, so what an event logs under that name is not checked, and its absence is no fault.
    name: 'an input and an output that are not records',
    schema: `namespace N {
  entity U; entity R;
  action "go" appliesTo { principal: U, resource: R, context: { input: Long, output?: String } };
}`,
    eventSchema: `decision event <A>::request {
  ...inputs(A), ...outputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String,
}`,
    policies: 'permit (principal, action, resource) when temporal { previous within 1h N::Action::"go"::request{} };',
    lines: [
      [flat('input: 5, '), false],
      [flat('input: { a: 1 }, '), true],
      [flat('input: "s", output: 5, '), true],
      [flat(''), true],
      [flat('output: "x", '), true],
    ],
  },
];
const replayTrace = (r: Replay) => r.lines.map(([line], i) => `@${(i + 1) * 10} ${line}`).join('\n') + '\n';

test('named event field types, Action-typed values and non-record inputs are read as the reference reads them', () => {
  for (const r of REPLAYS) {
    const options: Options = { schema: r.schema, policies: r.policies };
    if (r.eventSchema !== undefined) options.eventSchema = r.eventSchema;
    const e = new Engine(options);
    const events = parseTrace(replayTrace(r));
    r.lines.forEach(([line, allowed], i) => {
      assert.equal(e.process(events[i]!).decision?.allowed ?? false, allowed, `${r.name}, line ${i + 1}: ${line}`);
    });
  }
});

// ---------------------------------------------------------------- the reference itself

/**
 * Every expectation above that is a claim about the reference is put to it here: as a question (`validate` or
 * `replay`, with the files) and the answer that matters (loaded or not; each verdict, and whether it had an error).
 *
 * The reference's answers are recorded in test/fixtures/reference-agreement.json under a digest of the question,
 * so this runs where there is no reference binary (`npm test` on a CI runner) and is never skipped: an expectation
 * that is changed or added without its answer being recorded fails there. With a reference CLI available
 * (DOGWOOD_BIN, or DOGWOOD_REPO with a built CLI) every question is also asked of it, and the test fails if the
 * recording is not what it answers now;
 *
 *   UPDATE=1 DOGWOOD_BIN=<reference binary> node --test test/reference-agreement.test.ts
 *
 * records again.
 */
const RECORDING = join(import.meta.dirname, 'fixtures/reference-agreement.json');
const REFERENCE_COMMIT = '51a1647ba86f7d6235d7ec6a8dc417de015abbb6';
interface Recording { note: string; reference: string; answers: Record<string, string> }
interface Question { schema: string; eventSchema?: string; macros?: string; trace?: string; policy: string }
const bin = process.env['DOGWOOD_BIN'] ?? (process.env['DOGWOOD_REPO'] ? join(process.env['DOGWOOD_REPO'], 'target/release/dogwood') : '');
const haveReference = Boolean(bin) && existsSync(bin);

/** `P` or `F` for `validate`; for `replay`, a word per verdict (`+` ALLOW, `-` DENY, `!` with an error), `none`, or `E` when there is no replay. */
function askReference(dir: string, command: 'validate' | 'replay', q: Question): string {
  const file = (name: string, text: string) => { writeFileSync(join(dir, name), text); return join(dir, name); };
  const args = [command, '--format', 'json', '--policy-schema', file('schema.cedarschema', q.schema)];
  if (q.eventSchema !== undefined) args.push('--event-schema', file('events.dwschema', q.eventSchema));
  if (q.macros !== undefined) args.push('--macros', file('macros.dw', q.macros));
  if (q.trace !== undefined) args.push('--trace', file('trace.log', q.trace));
  let out: string;
  try { out = execFileSync(bin, [...args, file('policy.dw', q.policy)], { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (e) { out = String((e as { stdout?: string }).stdout ?? ''); }
  const report = JSON.parse(out) as { passed?: boolean; verdicts?: { verdict: string; errors?: string[] }[] };
  if (command === 'validate') return report.passed === true ? 'P' : 'F';
  if (!report.verdicts) return 'E';
  return report.verdicts.map((v) => `${v.verdict === 'allow' ? '+' : '-'}${v.errors?.length ? '!' : ''}`).join(' ') || 'none';
}
const verdictsOf = (answer: string): { allow: boolean; error: boolean }[] | undefined =>
  (answer === 'E' || answer === '?' ? undefined : answer === 'none' ? [] : answer.split(' ').map((w) => ({ allow: w[0] === '+', error: w.endsWith('!') })));

test('the reference accepts and rejects the same policy sets as the tests above, and gives the verdicts they expect', () => {
  assert.ok(loaded.length >= 80, `${loaded.length} policy sets recorded`);
  // Read at once. A recording that is not there yet (before the first UPDATE=1) is an empty one: every question is then unrecorded, and fails.
  let recording: Recording = { note: '', reference: '', answers: {} };
  try { recording = JSON.parse(readFileSync(RECORDING, 'utf8')) as Recording; }
  catch (e) { if ((e as { code?: unknown } | null)?.code !== 'ENOENT') throw e; }
  const updating = Boolean(process.env['UPDATE']) && haveReference;
  const dir = haveReference ? mkdtempSync(join(tmpdir(), 'dogwood-agreement-')) : '';
  const asked: Record<string, string> = {};
  const unrecorded: string[] = [], stale: string[] = [];
  /** The reference's answer: the recorded one, which must be what the CLI says now where there is one. */
  const ask = (what: string, command: 'validate' | 'replay', q: Question): string => {
    const key = createHash('sha256').update(JSON.stringify([command, q.schema, q.eventSchema ?? null, q.macros ?? null, q.trace ?? null, q.policy])).digest('hex');
    const recorded = recording.answers[key];
    if (haveReference) {
      const live = askReference(dir, command, q);
      if (!updating && recorded !== live) stale.push(`${what}: recorded ${recorded ?? 'nothing'}, the reference answers ${live}`);
      return (asked[key] = live);
    }
    if (recorded === undefined) unrecorded.push(what);
    return (asked[key] = recorded ?? '?');
  };
  const ANY = 'permit (principal, action, resource);';
  try {
    const disagreements: string[] = [];
    for (const { policies, macros, accepted } of loaded) {
      const passed = ask(`policy set:\n${policies}`, 'validate', { schema, eventSchema, ...(macros !== undefined ? { macros } : {}), policy: policies }) === 'P';
      if (passed !== accepted) disagreements.push(`ours ${accepted ? 'accepts' : 'rejects'}, reference ${passed ? 'accepts' : 'rejects'}:\n${policies}`);
    }
    // The schemas: a valid one passes validation with a policy that needs nothing from it.
    for (const [name, text, valid] of SCHEMAS) {
      const passed = ask(`schema "${name}"`, 'validate', { schema: text, policy: ANY }) === 'P';
      if (passed !== valid) disagreements.push(`schema "${name}": expected ${valid ? 'valid' : 'invalid'}, reference ${passed ? 'accepts' : 'rejects'}:\n${text}`);
    }
    // Entity data: the reference's verdict for each request, replayed through its CLI.
    for (const [name, envelope, allowed] of ENTITY_DATA) {
      const answer = ask(`entity data "${name}"`, 'replay', { schema: ENTITY_SCHEMA, trace: entityLine(envelope) + '\n', policy: ANY });
      const v = verdictsOf(answer)?.[0];
      if (!v || v.allow !== allowed || v.error === allowed) disagreements.push(`entity data "${name}": expected ${allowed ? 'allow' : 'deny with an error'}, reference says ${answer}`);
    }
    // Trace lines: what the reference makes of each.
    for (const [name, line, expected] of TRACE_LINES) {
      const answer = ask(`trace line "${name}"`, 'replay', { schema: ENTITY_SCHEMA, trace: line + '\n', policy: ANY });
      const verdicts = verdictsOf(answer);
      const allowed = verdicts?.length === 1 && verdicts[0]!.allow;
      if (allowed !== (expected !== 'unsafe')) disagreements.push(`trace line "${name}" (${expected}): the reference ${allowed ? 'allows the request' : `does not allow it (${answer})`}`);
    }
    // Event schemas: the valid ones are those the reference loads.
    for (const [name, text, expected] of EVENT_SCHEMAS) {
      const passed = ask(`event schema "${name}"`, 'validate', { schema: ES_SCHEMA, eventSchema: text, policy: ANY }) === 'P';
      if (passed !== (expected === 'valid')) disagreements.push(`event schema "${name}" (${expected}): reference ${passed ? 'accepts' : 'rejects'}:\n${text}`);
    }
    // Replays: the reference's verdict at every line.
    for (const r of REPLAYS) {
      const answer = ask(`replay "${r.name}"`, 'replay', { schema: r.schema, ...(r.eventSchema !== undefined ? { eventSchema: r.eventSchema } : {}), trace: replayTrace(r), policy: r.policies });
      const got = (verdictsOf(answer) ?? []).map((v) => v.allow);
      const want = r.lines.map(([, allowed]) => allowed);
      if (JSON.stringify(got) !== JSON.stringify(want)) disagreements.push(`replay "${r.name}": expected ${JSON.stringify(want)}, reference says ${answer}`);
    }
    const again = 'record again: UPDATE=1 DOGWOOD_BIN=<reference binary> node --test test/reference-agreement.test.ts';
    if (updating) {
      const answers = Object.fromEntries(Object.keys(asked).sort().map((k) => [k, asked[k]!]));
      writeFileSync(RECORDING, JSON.stringify({
        note: 'What the reference CLI answers to each question test/reference-agreement.test.ts puts to it, by the SHA-256 of the question (command and files). P/F: validate passed or failed. Otherwise the verdicts of a replay: + ALLOW, - DENY, ! with an evaluation error; none; E when nothing was replayed. Written by UPDATE=1 node --test test/reference-agreement.test.ts; do not edit.',
        reference: REFERENCE_COMMIT, answers,
      } satisfies Recording, null, 1) + '\n');
    } else {
      assert.deepEqual(unrecorded, [], `the reference's answer is not recorded for these; ${again}`);
      assert.deepEqual(stale, [], `the reference no longer answers what is recorded; ${again}`);
      assert.equal(recording.reference, REFERENCE_COMMIT);
      assert.deepEqual(Object.keys(recording.answers).filter((k) => !(k in asked)), [], `the recording holds answers to questions no test asks; ${again}`);
    }
    assert.deepEqual(disagreements, []);
  } finally { if (dir) rmSync(dir, { recursive: true, force: true }); }
});
