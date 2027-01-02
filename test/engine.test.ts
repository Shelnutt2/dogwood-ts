import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DogwoodError, Engine, MemoryStore, parseTraceLine, type Options } from '../src/index.ts';

const schema = `
namespace Ops {
  entity Agent; entity Gateway;
  action "Approve" appliesTo { principal: [Agent], resource: [Gateway], context: { input: { invoice: String } } };
  action "Pay" appliesTo { principal: [Agent], resource: [Gateway], context: { input: { invoice: String, amount: Long, note?: String } } };
}`;
// No pins: history is shared across principals, so one agent's approval can gate another's payment.
const eventSchema = `
max_horizon = 2h
decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String }
event <A>::response { ...inputs(A), ...outputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String }`;
const policies = `
// Pay only what someone else approved in the last hour...
permit (principal, action == Ops::Action::"Pay", resource)
when temporal {
  exists (who: Ops::Agent). (
    formerly within 1h Ops::Action::"Approve"::response{ input.invoice: context.input.invoice, callerPrincipal: who }
    && who != principal
  )
};
// ...and never more than 1000 per agent per hour, counting this request.
forbid (principal, action == Ops::Action::"Pay", resource)
when temporal {
  exists (total: Long). (
    (sum a for (a: Long), (t: Timepoint). where (
      formerly within 1h (Ops::Action::"Pay"::request{ input.amount: a, callerPrincipal: principal } && tp(t))
    )) == total && total > 1000
  )
};
permit (principal, action == Ops::Action::"Approve", resource);`;
const base: Options = { policies, schema, eventSchema };

const line = (ts: number, who: string, action: string, kind: string, input: string) =>
  parseTraceLine(`@${ts} scope(principal: Ops::Agent::"${who}", resource: Ops::Gateway::"g") request_context(input: ${input}) ` +
    `Ops::Action::"${action}"::${kind}(input: ${input}, callerPrincipal: Ops::Agent::"${who}", callerResource: Ops::Gateway::"g", requestId: "r${ts}")`);
const pay = (ts: number, who: string, amount: number, invoice = 'inv1') => line(ts, who, 'Pay', 'request', `{ invoice: "${invoice}", amount: ${amount} }`);
const approved = (ts: number, who: string, invoice = 'inv1') => line(ts, who, 'Approve', 'response', `{ invoice: "${invoice}" }`);
const allowed = (e: Engine, ev: ReturnType<typeof pay>) => e.process(ev).decision?.allowed;

test('default deny, then separation of duty', () => {
  const e = new Engine(base);
  assert.equal(allowed(e, pay(0, 'a', 10)), false, 'nothing approved yet');
  assert.deepEqual(e.process(approved(10, 'a')), { recorded: true });
  assert.equal(allowed(e, pay(20, 'a', 10)), false, 'self-approval does not count');
  e.process(approved(30, 'b'));
  assert.equal(allowed(e, pay(40, 'a', 10)), true);
  assert.equal(allowed(e, pay(50, 'a', 10, 'other')), false, 'a different invoice is not approved');
});

test('windows are inclusive and expire', () => {
  const e = new Engine(base);
  e.process(approved(0, 'b'));
  assert.equal(allowed(e, pay(3600, 'a', 1)), true, 'exactly one hour back is in the window');
  assert.equal(allowed(e, pay(3601, 'a', 1)), false);
});

test('a forbid overrides a permit, and denied attempts still count', () => {
  const e = new Engine(base);
  e.process(approved(0, 'b'));
  assert.equal(allowed(e, pay(1, 'a', 600)), true);
  const second = e.process(pay(2, 'a', 600)).decision!;
  assert.equal(second.allowed, false, '1200 in the hour');
  assert.deepEqual(second.rules, [1]);
  assert.equal(allowed(e, pay(3, 'a', 1)), false, 'the denied attempt is in history');
});

test('fails closed on anything it cannot evaluate', () => {
  const e = new Engine(base);
  e.process(approved(0, 'b'));
  const bad = pay(1, 'a', 1);
  bad.context.set('extra', 'x');
  assert.match(e.process(bad).decision!.errors[0]!, /context/);
  assert.equal(e.process({ ...pay(2, 'a', 1), kind: 'mystery' }).decision!.allowed, false, 'unknown kind');
  assert.equal(e.process({ ...pay(3, 'a', 1), action: 'Nope' }).decision!.allowed, false, 'unknown action');
  const spoof = approved(4, 'a');
  spoof.logged.set('callerPrincipal', { k: 'entity', type: 'Ops::Agent', id: 'b' });
  assert.deepEqual(e.process(spoof).recorded, false, 'cannot log an approval as someone else');
  assert.equal(e.process(pay(10, 'a', 1)).recorded, true);
  assert.equal(e.process(approved(9, 'b')).recorded, false, 'time may not run backwards');
  const tiny = new Engine({ ...base, stepBudget: 3 });
  assert.match(tiny.process(pay(0, 'a', 1)).decision!.errors[0]!, /budget/);
  const full = new Engine({ ...base, historyLimit: 1 });
  full.process(approved(0, 'b'));
  assert.equal(full.process(pay(1, 'a', 1)).decision!.allowed, false, 'a full history denies instead of forgetting');
});

test('a policy that errors denies by default; Cedar-style skipping is opt-in', () => {
  // Reading the optional `note` unguarded is a type error, refused at load; it cannot reach a request.
  const unguarded = `forbid (principal, action == Ops::Action::"Pay", resource) when { context.input.note == "blocked" };`;
  assert.throws(() => new Engine({ ...base, policies: unguarded }), /unable to guarantee safety of access to optional attribute `input.note`/);
  // An overflow is well typed and fails only when evaluated.
  const p = `permit (principal, action, resource);
             forbid (principal, action == Ops::Action::"Pay", resource) when { context.input.amount + 9223372036854775807 > 0 };`;
  const strict = new Engine({ ...base, policies: p });
  assert.equal(allowed(strict, pay(0, 'a', 1)), false, 'the forbid could not be evaluated');
  const lax = new Engine({ ...base, policies: p, onPolicyError: 'skip' });
  const d = lax.process(pay(0, 'a', 1)).decision!;
  assert.equal(d.allowed, true);
  assert.equal(d.errors.length, 1);
});

test('events older than max_horizon are dropped', () => {
  const store = new MemoryStore();
  const e = new Engine({ ...base, store });
  for (let i = 0; i < 50; i++) e.process(approved(i, 'b'));
  assert.equal(store.size, 50);
  e.process(approved(100_000, 'b'));
  assert.equal(store.size, 1);
});

test('policies that can never work are rejected at load', () => {
  const load = (body: string) => () => new Engine({ ...base, policies: `permit (principal, action == Ops::Action::"Pay", resource) when temporal { ${body} };` });
  const P = 'Ops::Action::"Pay"::request';
  assert.throws(load(`formerly within 1h ${P}{ input.amount: a } && a > 5`), /not bound/);
  assert.throws(load(`exists (a: Long). (a > 5 && formerly within 1h ${P}{ input.amount: a })`), /before anything restricts/);
  assert.throws(load(`exists (u: String). !${P}{ input.invoice: u }`), DogwoodError);
  assert.throws(load(`formerly within 3h ${P}{}`), /max_window/);
  assert.throws(load(`formerly within 2h (formerly within 2h ${P}{})`), /max_horizon/);
  assert.throws(load(`formerly within 1h ${P}{ input.nope: 1 }`), /not a field/);
  assert.throws(load(`formerly within 1h ${P}{ input.amount: "ten" }`), /expects `int` but got `string`/);
  assert.throws(load(`formerly within 1h ${P}{} || true`), DogwoodError);
  assert.throws(load(`context.input.amount > 5`), /monitors nothing/);
  assert.throws(() => new Engine({ ...base, policies: 'permit (principal, action, resource) when { Risk::Score(context.input.invoice).ok };' }), /provider `Risk::Score` is not present in the provider declarations/);
});

test('like is linear-time and honours escaped stars', () => {
  const p = (pat: string) => new Engine({ ...base, policies: `permit (principal, action, resource) when { context.input.invoice like "${pat}" };` });
  assert.equal(allowed(p('inv*'), pay(0, 'a', 1)), true);
  assert.equal(allowed(p('inv\\*'), pay(0, 'a', 1)), false);
  assert.equal(allowed(p('inv\\*'), pay(0, 'a', 1, 'inv*')), true);
  const start = Date.now();
  assert.equal(allowed(p('*a*a*a*a*a*a*a*a*a*a*b'), pay(0, 'a', 1, 'a'.repeat(5000))), false);
  assert.ok(Date.now() - start < 2000);
});
