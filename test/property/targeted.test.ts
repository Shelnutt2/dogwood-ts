/**
 * Properties checked on random traces over one fixed schema, with policies
 * chosen so the property has teeth: positional operators for partitioning,
 * windows as long as the horizon for eviction, a policy that always errors
 * for the error rule. (The generated cases of engine.test.ts are broader but
 * exercise these corners less often.)
 *
 *   PROPERTY_CASES=2000 PROPERTY_SEED=7 node --test test/property/targeted.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Engine, parseTraceLine, type Event, type Options, type Outcome } from '../../src/index.ts';
import { Rng } from '../differential/prng.ts';

const CASES = Number(process.env['PROPERTY_CASES'] ?? 150);
const SEED = process.env['PROPERTY_SEED'] ?? '1';

const schema = `
namespace Ops {
  entity Agent; entity Gateway;
  action "Login" appliesTo { principal: [Agent], resource: [Gateway], context: { input: { device: String } } };
  action "Approve" appliesTo { principal: [Agent], resource: [Gateway], context: { input: { invoice: String } } };
  action "Pay" appliesTo { principal: [Agent], resource: [Gateway], context: { input: { invoice: String, amount: Long } } };
}`;
const HORIZON = 100;
const fields = (pin: boolean) => `...inputs(A), ${pin ? 'pin callerPrincipal: principalType(A) = principal' : 'callerPrincipal: principalType(A)'}, requestId: String`;
const eventSchema = (pin: boolean, horizon: boolean) => `${horizon ? `max_horizon = ${HORIZON}s\n` : ''}decision event <A>::request { ${fields(pin)} }
event <A>::response { ${fields(pin)} }
event <A>::error { ${fields(pin)} }`;

const PRINCIPALS = ['ann', 'bob', 'cy'];
const ACTIONS: [string, (rng: Rng) => string][] = [
  ['Login', (rng) => `{ device: "${rng.pick(['d1', 'd2'])}" }`],
  ['Approve', (rng) => `{ invoice: "${rng.pick(['i1', 'i2'])}" }`],
  ['Pay', (rng) => `{ invoice: "${rng.pick(['i1', 'i2'])}", amount: ${rng.pick([1, 5, 600])} }`],
];
/** A random trace in time order: three principals interleaved, ties, and gaps that straddle `edge` seconds. */
function trace(rng: Rng, edge: number): Event[] {
  const out: Event[] = [];
  let ts = rng.int(5);
  const n = rng.range(6, 30);
  for (let i = 0; i < n; i++) {
    ts += rng.weighted([[3, 0], [4, 1], [3, rng.range(2, 9)], [3, edge - 1], [3, edge], [3, edge + 1], [1, rng.range(edge, 3 * edge)]] as const);
    const who = rng.pick(PRINCIPALS), [action, input] = rng.pick(ACTIONS), kind = rng.weighted([[5, 'request'], [3, 'response'], [1, 'error']] as const);
    const body = input(rng);
    out.push(parseTraceLine(`@${ts} scope(principal: Ops::Agent::"${who}", resource: Ops::Gateway::"g") request_context(input: ${body}) Ops::Action::"${action}"::${kind}(input: ${body}, callerPrincipal: Ops::Agent::"${who}", requestId: "r${i}")`));
  }
  return out;
}
const run = (options: Options, events: readonly Event[]): Outcome[] => { const e = new Engine(options); return events.map((ev) => e.process(ev)); };
const P = (action: string, kind: string, args = '') => `Ops::Action::"${action}"::${kind}{${args}}`;
const when = (body: string, effect = 'permit') => `${effect} (principal, action, resource) when temporal { ${body} };`;

/** Policies whose answer depends on which event is "the previous one" or on every step since an anchor. */
const POSITIONAL = [
  when(`previous within 1h ${P('Login', 'request')}`),
  when(`previous within 1h ${P('Approve', 'response')}`),
  when(`!previous within 1h ${P('Pay', 'request')}`),
  when(`previous within 1h (previous within 1h ${P('Login', 'request')})`),
  when(`!${P('Pay', 'request')} since within 1h ${P('Login', 'request')}`),
  when(`${P('Approve', 'response')} since within 1h ${P('Login', 'response')}`),
  when(`exists (i: String). (${P('Pay', 'request', ' input.invoice: i ')} && previous within 1h ${P('Approve', 'response', ' input.invoice: i ')})`),
  when(`exists (n: Long). ((count for (t: Timepoint). where (formerly within 1h (${P('Pay', 'request')} && tp(t)))) == n && n >= 2)`),
];

test('under a pin on every kind, a principal\'s decisions depend only on that principal\'s events', () => {
  let compared = 0, differsUnpinned = 0;
  for (let i = 0; i < CASES; i++) {
    const rng = new Rng(`targeted-${SEED}:partition:${i}`);
    const events = trace(rng, 10);
    const policies = rng.sample(POSITIONAL, rng.range(1, 2)).join('\n');
    const options: Options = { policies, schema, eventSchema: eventSchema(true, false) };
    const full = run(options, events);
    for (const who of PRINCIPALS) {
      const mine = events.map((ev, at) => ({ ev, at })).filter(({ ev }) => ev.principal?.id === who);
      const alone = run(options, mine.map((m) => m.ev));
      alone.forEach((o, j) => { compared++; assert.deepEqual(o, full[mine[j]!.at], `case ${i}, ${who}, event ${mine[j]!.at}\n${policies}`); });
    }
    // The same policies without the pin see everybody's events: if that never changed a decision, this test would prove nothing.
    const shared = run({ ...options, eventSchema: eventSchema(false, false) }, events);
    if (shared.some((o, at) => o.decision?.allowed !== full[at]!.decision?.allowed)) differsUnpinned++;
  }
  assert.ok(compared > CASES * 5);
  assert.ok(differsUnpinned > CASES / 10, `only ${differsUnpinned} of ${CASES} traces are decided differently without the pin`);
});

/** Policies that look back exactly as far as the horizon allows. */
const TO_THE_HORIZON = [
  when(`formerly within ${HORIZON}s ${P('Approve', 'response')}`),
  when(`!formerly within ${HORIZON}s ${P('Login', 'request')}`),
  when(`formerly within ${HORIZON / 2}s (${P('Login', 'response')} && formerly within ${HORIZON / 2}s ${P('Approve', 'response')})`),
  when(`exists (n: Long). ((count for (t: Timepoint). where (formerly within ${HORIZON}s (${P('Pay', 'request')} && tp(t)))) == n && n >= 3)`, 'forbid'),
  when(`exists (total: Long). ((sum a for (a: Long), (t: Timepoint). where (formerly within ${HORIZON}s (${P('Pay', 'request', ' input.amount: a ')} && tp(t)))) == total && total > 600)`, 'forbid'),
  when(`!${P('Pay', 'request')} since within ${HORIZON}s ${P('Login', 'request')}`),
  when(`previous within ${HORIZON}s ${P('Login', 'request')}`),
  'permit (principal, action, resource);',
];

test('dropping history past max_horizon never changes a decision, for windows right up to the horizon', () => {
  let evicted = 0, allows = 0, denies = 0;
  for (let i = 0; i < CASES; i++) {
    const rng = new Rng(`targeted-${SEED}:horizon:${i}`);
    const events = trace(rng, rng.pick([HORIZON, HORIZON / 2, HORIZON / 4]));
    const policies = rng.sample(TO_THE_HORIZON, rng.range(1, 3)).join('\n');
    for (const pin of [true, false]) {
      const options: Options = { policies, schema, eventSchema: eventSchema(pin, true) };
      const dropping = run(options, events);
      // With `monotonicTime: false` nothing is ever dropped.
      assert.deepEqual(dropping, run({ ...options, monotonicTime: false }, events), `case ${i}, pin ${pin}\n${policies}`);
      for (const o of dropping) { if (o.decision?.allowed) allows++; else if (o.decision) denies++; }
    }
    if (events.some((ev) => ev.ts - events[0]!.ts > HORIZON)) evicted++;
  }
  assert.ok(evicted > CASES / 2, `${evicted} traces outlast the horizon`);
  assert.ok(allows > CASES && denies > CASES, `${allows} ALLOW, ${denies} DENY`);
});

test('a policy that errors denies the request by default, whatever else would allow it', () => {
  // Integer overflow is an evaluation error no validator rules out.
  const erroring = 'permit (principal, action, resource) when { context.input has amount && context.input.amount + 9223372036854775807 > 0 };';
  let erred = 0, clean = 0;
  for (let i = 0; i < CASES; i++) {
    const rng = new Rng(`targeted-${SEED}:error:${i}`);
    const events = trace(rng, 10);
    const policies = `permit (principal, action, resource);\n${erroring}`;
    const strict = run({ policies, schema, eventSchema: eventSchema(true, false) }, events);
    const lenient = run({ policies, schema, eventSchema: eventSchema(true, false), onPolicyError: 'skip' }, events);
    strict.forEach((o, at) => {
      if (!o.decision) return;
      if (events[at]!.action === 'Pay') {
        erred++;
        assert.deepEqual({ allowed: o.decision.allowed, rules: o.decision.rules }, { allowed: false, rules: [] }, `case ${i}, event ${at}`);
        assert.match(o.decision.errors[0] ?? '', /policy 1/);
        // Cedar's rule skips the erroring policy, and the other permit allows.
        assert.deepEqual({ allowed: lenient[at]!.decision!.allowed, rules: lenient[at]!.decision!.rules }, { allowed: true, rules: [0] });
        assert.ok(lenient[at]!.decision!.errors.length > 0, 'the error is still reported');
      } else {
        clean++;
        assert.deepEqual(o.decision, { allowed: true, rules: [0], errors: [] }, `case ${i}, event ${at}`);
      }
    });
  }
  assert.ok(erred > CASES && clean > CASES, `${erred} erroring and ${clean} clean decisions`);
});

test('an erroring forbid denies too, and under Cedar\'s rule it is the forbid that is lost', () => {
  // The reason `deny` is the default: skipping an erroring forbid turns a deny into an allow.
  const policies = 'permit (principal, action, resource);\nforbid (principal, action, resource) when { context.input has amount && context.input.amount + 9223372036854775807 > 0 };';
  const events = trace(new Rng(`targeted-${SEED}:forbid`), 10).filter((ev) => ev.action === 'Pay' && ev.kind === 'request');
  assert.ok(events.length > 0);
  for (const o of run({ policies, schema, eventSchema: eventSchema(true, false) }, events)) assert.equal(o.decision?.allowed, false);
  for (const o of run({ policies, schema, eventSchema: eventSchema(true, false), onPolicyError: 'skip' }, events)) assert.equal(o.decision?.allowed, true);
});
