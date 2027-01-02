import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Expr, Policy } from '../src/ast.ts';
import { parseCedarSchema, showType } from '../src/cedar-schema.ts';
import { DogwoodError, Engine } from '../src/index.ts';
import * as api from '../src/index.ts';
import { unvalidated, validationIsOff } from '../src/internal/unvalidated.ts';
import { parse } from '../src/parser.ts';
import { MAX_EXPR_DEPTH, TypecheckError, assertWellTyped, isHoistedName, isSubtype, leastUpperBound, typecheckPolicies } from '../src/typecheck.ts';
import { FAMILIES } from './typecheck-cases.ts';

/** Load a policy set the way a caller does; the diagnostic, or null when it loads. */
function load(schema: string, policies: string, eventSchema?: string): string | null {
  try {
    new Engine({ policies, schema, ...(eventSchema === undefined ? {} : { eventSchema }) });
    return null;
  } catch (e) {
    if (!(e instanceof DogwoodError)) throw e;
    return e.message;
  }
}

// One test per rule family. Each family has policies that must load and policies that must not.
for (const [family, cases] of Object.entries(FAMILIES)) {
  test(`type checker: ${family}`, () => {
    const wrong: string[] = [];
    for (const [name, schema, policies, expected, eventSchema] of cases) {
      const got = load(schema, policies, eventSchema);
      if (expected === null ? got !== null : got === null || !got.includes(expected)) {
        wrong.push(`${name}: expected ${expected === null ? 'to load' : `a refusal mentioning "${expected}"`}, got ${got === null ? 'a loaded policy set' : `"${got}"`}`);
      }
    }
    assert.deepEqual(wrong, []);
    assert.ok(cases.some((c) => c[3] !== null), 'the family has a policy set that must be refused');
    assert.ok(family === 'built-in call syntax' || cases.some((c) => c[3] === null), 'the family has a policy set that must load');
  });
}

const SCHEMA = `
entity User = { name: String, age?: Long };
entity Doc;
action view appliesTo { principal: [User], resource: [Doc], context: { n: Long } };
action idle;`;
const schema = parseCedarSchema(SCHEMA);
const check = (policies: string) => typecheckPolicies(parse(policies).policies, schema);

test('a finding names its policy and the check it comes from', () => {
  const found = check(`
    permit (principal, action, resource) when { context.n == 1 };
    permit (principal, action, resource) when { principal.age > 1 };
    permit (principal, action == Action::"idle", resource);
    permit (principal, action, resource) when { principal.name.frob() };
    permit (principal, action, resource) when { context has providers };`);
  assert.deepEqual(found.map((f) => [f.policy, f.kind]), [[1, 'type'], [2, 'promoted'], [2, 'promoted'], [3, 'syntax'], [4, 'context'], [4, 'promoted']]);
  assert.match(found[0]!.message, /^unable to guarantee safety of access to optional attribute `age` on entity type `User`$/);
  assert.match(found[1]!.message, /^unable to find an applicable action/);
  assert.match(found[2]!.message, /^policy is impossible/);
});

test('every finding is reported, not only the first', () => {
  const policies = parse('permit (principal, action, resource) when { context.n == "a" && principal.nope == 1 };\nforbid (principal, action, resource) when { 1 < "b" };').policies;
  assert.throws(() => assertWellTyped(policies, schema), (e: unknown) => {
    assert.ok(e instanceof TypecheckError && e instanceof DogwoodError);
    assert.equal(e.message, [
      'for policy `policy_0`, the types Long and String are not compatible',
      'for policy `policy_0`, attribute `nope` on entity type `User` not found',
      'for policy `policy_1`, unexpected type: expected Long but saw String',
    ].join('\n'));
    assert.equal(e.findings.length, 3);
    return true;
  });
  assert.doesNotThrow(() => assertWellTyped(parse('permit (principal, action, resource) when { context.n == 1 };').policies, schema));
});

test('an error is reported only where Cedar reaches it', () => {
  // The scope makes the condition unreachable for `idle`, and `false &&` makes the right side unreachable everywhere.
  assert.deepEqual(check('permit (principal, action, resource) when { true || principal.nope == 1 };'), []);
  assert.deepEqual(check('permit (principal, action, resource) when { (false && principal.nope == 1) || context.n == 1 };'), []);
  assert.deepEqual(check('permit (principal, action, resource) when { true && principal.nope == 1 };').map((f) => f.message), ['attribute `nope` on entity type `User` not found']);
});

test('a condition nested too deeply is refused, not a stack overflow', () => {
  const nest = (depth: number, wrap: (e: Expr) => Expr): Policy[] => {
    let e: Expr = { t: 'lit', v: true };
    for (let i = 0; i < depth; i++) e = wrap(e);
    return [{ ...parse('permit (principal, action, resource);').policies[0]!, conditions: [{ unless: false, expr: e }] }];
  };
  const shapes: ((e: Expr) => Expr)[] = [
    (e) => ({ t: 'not', e: { t: 'not', e } }),
    (e) => ({ t: 'and', l: e, r: { t: 'lit', v: true } }),
    (e) => ({ t: 'or', l: { t: 'lit', v: false }, r: e }),
    (e) => ({ t: 'if', c: { t: 'lit', v: true }, a: e, b: { t: 'lit', v: true } }),
    (e) => ({ t: 'bin', op: '==', l: { t: 'set', items: [{ t: 'record', fields: [['a', e]] }] }, r: { t: 'lit', v: true } }),
  ];
  for (const wrap of shapes) {
    const found = typecheckPolicies(nest(100_000, wrap), schema);
    assert.deepEqual(found.map((f) => [f.kind, f.message]), [['syntax', `a condition is nested more than ${MAX_EXPR_DEPTH} levels deep`]]);
  }
  // At the limit the check still runs to completion on the default stack.
  for (const wrap of shapes.slice(0, 3)) assert.deepEqual(typecheckPolicies(nest(MAX_EXPR_DEPTH / 2 - 2, wrap), schema), []);
  assert.throws(() => assertWellTyped(nest(100_000, shapes[0]!), schema), DogwoodError);
});

test('a schema nested too deeply is refused, not a stack overflow', () => {
  const deep = (n: number) => `entity U = { a: ${'Set<'.repeat(n)}Long${'>'.repeat(n)} }; action a appliesTo { principal: [U], resource: [U] };`;
  assert.doesNotThrow(() => parseCedarSchema(deep(50)));
  // The reference's scan of the text: 64 brackets open at once, the entity's braces included.
  assert.doesNotThrow(() => parseCedarSchema(deep(63)));
  assert.throws(() => parseCedarSchema(deep(64)), /schema: nested too deeply at offset \d+: more than 64 records/);
  assert.throws(() => parseCedarSchema(deep(100_000)), /schema: nested too deeply/);
  assert.throws(() => parseCedarSchema(`entity U = ${'{ a: '.repeat(100_000)}Long${' }'.repeat(100_000)};`), /schema: nested too deeply/);
  // Deeper than 200 levels only through common types, which no scan of the text sees (README, "Nesting").
  const through = (n: number) => `type T0 = Long; ${Array.from({ length: n }, (_, i) => `type T${i + 1} = Set<T${i}>;`).join(' ')} entity U = { a: T${n} }; action a appliesTo { principal: [U], resource: [U] };`;
  assert.doesNotThrow(() => parseCedarSchema(through(150)));
  assert.throws(() => parseCedarSchema(through(100_000)), /schema: type nesting is too deep/);
});

test('an expression the checker does not model is typed by the hook, or refused', () => {
  const policies = parse('permit (principal, action, resource) when { context.n == 1 };').policies;
  const call: Expr = { t: 'call', name: 'Risk::Score', args: [{ t: 'var', name: 'principal' }] };
  policies[0]!.conditions = [{ unless: false, expr: { t: 'bin', op: '<', l: call, r: { t: 'lit', v: { k: 'long', v: 3n } } } }];
  assert.deepEqual(typecheckPolicies(policies, schema).map((f) => [f.kind, f.message]), [['syntax', 'unresolved call to `Risk::Score`']]);
  assert.deepEqual(typecheckPolicies(policies, schema, { leafType: (e) => (e === call ? { k: 'long' } : undefined) }), []);
  assert.deepEqual(typecheckPolicies(policies, schema, { leafType: () => ({ k: 'string' }) }).map((f) => f.message), ['unexpected type: expected Long but saw String']);
});

test('strict subtyping and least upper bounds', () => {
  const user = { k: 'entity', name: 'User' } as const, doc = { k: 'entity', name: 'Doc' } as const;
  const rec = (required: boolean) => ({ k: 'record', open: false, attrs: new Map([['a', { ty: { k: 'long' } as const, required }]]) }) as const;
  assert.equal(showType(leastUpperBound({ k: 'bool', v: true }, { k: 'bool', v: false })!), 'Bool');
  assert.equal(showType(leastUpperBound({ k: 'set', of: { k: 'bool', v: true } }, { k: 'set', of: { k: 'bool', v: undefined } })!), 'Set<Bool>');
  assert.equal(leastUpperBound(user, doc), null);
  assert.equal(leastUpperBound({ k: 'long' }, { k: 'string' }), null);
  assert.equal(leastUpperBound(rec(true), rec(false)), null);
  assert.equal(showType(leastUpperBound(rec(false), rec(false))!), '{a?: Long,}');
  assert.equal(isSubtype(user, { k: 'anyEntity' }, false), true);
  assert.equal(isSubtype(user, { k: 'anyEntity' }, true), false);
  assert.equal(isSubtype({ k: 'never' }, user, true), true);
});

test('the names lowering reserves in the request context', () => {
  for (const name of ['providers', 'rule__temporal_0', 'a__temporal_12', '__temporal_7']) assert.equal(isHoistedName(name), true, name);
  for (const name of ['provider', 'a__temporal_', 'a__temporal_x', 'temporal_0', 'a__temporal_1x']) assert.equal(isHoistedName(name), false, name);
});

test('validation cannot be switched off through the public interface', () => {
  const options = { schema: SCHEMA, policies: 'permit (principal, action, resource) when { principal.nope == 1 };' };
  assert.throws(() => new Engine(options), TypecheckError);
  // The option the prototype had is gone: an object that still carries it is validated like any other.
  assert.throws(() => new Engine({ ...options, unsafeSkipValidation: true } as typeof options), TypecheckError);
  // Nothing exported from the entry point is, or leads to, the key the test harness uses.
  assert.equal(Object.values(api).includes(unvalidated as never), false);
  assert.equal(Object.values(api).includes(validationIsOff as never), false);
  // The constructor takes one argument: nothing passed after the options is a switch.
  const extra = Engine as unknown as new (...args: unknown[]) => Engine;
  for (const second of [Symbol('dogwood-ts unvalidated load'), Symbol.for('dogwood-ts unvalidated load'), true, { unvalidated: true }]) assert.throws(() => new extra(options, second), TypecheckError);
  // The test harness's way in is a module of `src/internal` that the published build replaces with a stub (scripts/build.mjs).
  assert.doesNotThrow(() => unvalidated(() => new Engine(options)));
  // It is off again as soon as the callback returns, or throws.
  assert.equal(validationIsOff(), false);
  assert.throws(() => unvalidated(() => { throw new Error('inside'); }), /inside/);
  assert.equal(validationIsOff(), false);
  assert.throws(() => new Engine(options), TypecheckError);
});
