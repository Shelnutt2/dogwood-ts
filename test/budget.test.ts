/**
 * The step budget bounds a decision's work (security review, G-01): events
 * outside a window are not walked, comparing large sets is linear and
 * charged, and Cedar evaluation and hierarchy walks are charged too. The
 * reviewer's three reproducers, scaled down, each come back promptly.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUDGET_MESSAGE, Budget, DEFAULT_STEP_BUDGET } from '../src/budget.ts';
import { CedarEvaluationError, DogwoodError, Engine, EngineLimitError, parseTraceLine, type Event, type Options, type Outcome, type Value } from '../src/index.ts';
import { equals, extension, memberKey, valueKey } from '../src/values.ts';

const BUDGET = /temporal evaluation budget exceeded$/;
/** Run `f` and say how long it took: generous bounds, since the machine may be busy (without the fix these take many seconds to minutes). */
function timed<T>(limitMs: number, what: string, f: () => T): T {
  const t0 = performance.now();
  const out = f();
  const ms = performance.now() - t0;
  assert.ok(ms < limitMs, `${what} took ${ms.toFixed(0)} ms`);
  return out;
}
const outOfSteps = (o: Outcome) => o.decision !== undefined && !o.decision.allowed && o.decision.rules.length === 0 && o.decision.errors.length > 0 && o.decision.errors.every((e) => BUDGET.test(e));

test('running out of steps is the engine\'s limit error, with the code `step-budget`, and never an error `skip` may skip', () => {
  const b = new Budget(2);
  b.charge(2);
  assert.throws(() => b.charge(1), (e: unknown) => e instanceof EngineLimitError && e instanceof DogwoodError && !(e instanceof CedarEvaluationError)
    && e.code === 'step-budget' && e.message === BUDGET_MESSAGE && BUDGET.test(e.message));
  assert.equal(new Budget().limit, DEFAULT_STEP_BUDGET);
});

const docs = `namespace App { entity User; entity Doc;
 action "Read", "Ping", "Write" appliesTo { principal: [User], resource: [Doc], context: { input: { document: String } } };
}`;
const request = (ts: number, action: string, doc: string): Event => parseTraceLine(`@${ts} scope(principal: App::User::"mallory", resource: App::Doc::"d1") request_context(input: { document: "${doc}" }) App::Action::"${action}"::request(input: { document: "${doc}" }, callerPrincipal: App::User::"mallory", callerResource: App::Doc::"d1", requestId: "r${ts}", sessionId: "s")`);
// "No Write if, in the last hour, a document was pinged twice within a second of being read": three nested windows.
const nested = `permit (principal, action, resource);
forbid (principal, action == App::Action::"Write", resource)
when temporal { exists (d: String). formerly within 1h (App::Action::"Ping"::request{ input.document: d } && formerly within 1h (App::Action::"Ping"::request{ input.document: d } && formerly within 1s App::Action::"Read"::request{ input.document: d })) };`;

test('reproducer 1: events outside the window cost nothing per loop, and nested windows run out of steps promptly', () => {
  // 12000 requests from more than an hour ago, then pings inside the hour, then the Write.
  const old = 12_000;
  const run = (options: Partial<Options>, inWindow: number): Outcome => {
    const engine = new Engine({ schema: docs, policies: nested, ...options });
    for (let i = 0; i < old; i++) engine.process(request(0, 'Ping', 'old'));
    for (let i = 0; i < inWindow; i++) engine.process(request(10_000 + 2 * i, 'Ping', 'same'));
    return timed(5000, `the Write after ${old} old and ${inWindow} recent requests`, () => engine.process(request(10_000 + 2 * inWindow, 'Write', 'x')));
  };
  // Rescanning, 600 pings in the window need more than twice the default budget: a prompt deny that says so.
  // (Before: no budget error, and each of ~180000 inner loops walked all 12600 events.)
  const rescan = run({ incremental: false }, 600);
  assert.ok(outOfSteps(rescan), JSON.stringify(rescan.decision));
  assert.equal(rescan.recorded, true);
  // From the index the same decision is within the budget, and right: nothing was ever read, so nothing forbids.
  assert.deepEqual(run({}, 150).decision, { allowed: true, rules: [0], errors: [] });
  // The old events do not count against a rescan beyond being looked at once: 40 pings in the window fit easily.
  assert.deepEqual(run({ incremental: false, stepBudget: old + 40_000 }, 40).decision, { allowed: true, rules: [0], errors: [] });
  // Either evaluator runs out when the window holds more than the budget allows.
  assert.ok(outOfSteps(run({}, 1500)));
  // With timestamps out of order a rescan can skip nothing, and every event it looks at is charged:
  // its three nested loops over 2030 events are more than the default budget. The index still names the few events that matter.
  const unordered = (options: Partial<Options>): Outcome => {
    const engine = new Engine({ schema: docs, policies: nested, monotonicTime: false, ...options });
    for (let i = 0; i < 2000; i++) engine.process(request(i % 2 ? 0 : 5, 'Ping', 'old'));
    for (let i = 0; i < 30; i++) engine.process(request(10_000 + 2 * i, 'Ping', 'same'));
    return engine.process(request(10_100, 'Write', 'x'));
  };
  assert.ok(outOfSteps(unordered({ incremental: false })), '30 x 30 x 2030 steps');
  assert.deepEqual(unordered({ incremental: false, stepBudget: 5_000_000 }).decision, { allowed: true, rules: [0], errors: [] });
  assert.deepEqual(unordered({ stepBudget: 20_000 }).decision, { allowed: true, rules: [0], errors: [] });
  assert.ok(outOfSteps(unordered({ stepBudget: 1500 })), 'the index walk is charged for the old events it passes over');
});

const sets = `namespace App { entity User; entity Doc;
 action "Read", "Check" appliesTo { principal: [User], resource: [Doc], context: { input: { a: Set<String>, b: Set<String> } } };
}`;
const withSets = (ts: number, action: string, a: string[], b: string[]): Event => {
  const input = `{ a: [${a.join(',')}], b: [${b.join(',')}] }`;
  return parseTraceLine(`@${ts} scope(principal: App::User::"m", resource: App::Doc::"d") request_context(input: ${input}) App::Action::"${action}"::request(input: ${input}, callerPrincipal: App::User::"m", callerResource: App::Doc::"d", requestId: "r")`);
};
const strings = (n: number) => Array.from({ length: n }, (_, i) => `"k${i}"`);

test('reproducer 2: comparing two large sets is linear, right, and charged by size', () => {
  // 10000 members: the largest round size whose event (the two sets, in the context and logged) is within the engine's bounds on one
  // event (`maxEventBytes`, 1 MiB by default; the reviewer's 32000 is now refused at the gate, which test/security/replay-findings.ts shows).
  const a = strings(10_000), reversed = [...a].reverse(), other = [...a.slice(1), '"x"'];
  for (const [cond, same, different] of [
    ['context.input.a == context.input.b', true, false],
    ['context.input.a.containsAll(context.input.b)', true, false],
    ['context.input.a.containsAny(context.input.b)', true, true],
    ['context.input.a != context.input.b', false, true],
  ] as const) {
    const engine = new Engine({ schema: sets, policies: `permit (principal, action, resource);\nforbid (principal, action, resource) when { ${cond} };`, historyLimit: 10 });
    const expected = (forbidden: boolean) => (forbidden ? { allowed: false, rules: [1], errors: [] } : { allowed: true, rules: [0], errors: [] });
    // (Before: 12.7 s for `==` and 5.7 s for `containsAll` on sets of 32000, quadratic in the size.)
    assert.deepEqual(timed(3000, `${cond} on two sets of 10000`, () => engine.process(withSets(1, 'Read', a, reversed))).decision, expected(same), cond);
    assert.deepEqual(timed(3000, `${cond} on two sets of 10000`, () => engine.process(withSets(2, 'Read', a, other))).decision, expected(different), cond);
    // The comparison is charged by the members it looks at: a budget smaller than the sets denies.
    const tight = new Engine({ schema: sets, policies: `permit (principal, action, resource);\nforbid (principal, action, resource) when { ${cond} };`, stepBudget: 5_000 });
    assert.ok(outOfSteps(tight.process(withSets(1, 'Read', a, reversed))), cond);
  }
});

test('reproducer 3: a large set compared with every event in the window runs out of steps promptly', () => {
  const policies = `permit (principal, action, resource);
forbid (principal, action == App::Action::"Check", resource) when temporal { formerly within 1h App::Action::"Read"::request{ input.a: context.input.a } };`;
  const a = strings(2000);
  for (const incremental of [true, false]) {
    const engine = new Engine({ schema: sets, policies, incremental });
    // Reads whose sets share all but one member with the Check's, so every comparison runs to the end and fails.
    for (let i = 0; i < 150; i++) engine.process(withSets(i, 'Read', [...a.slice(1), `"x${i}"`], []));
    // 150 comparisons of two sets of 2000 are 600000 steps, more than the default budget. (Before: 402 steps and 35 s at 400 x 4000.)
    const out = timed(3000, 'the Check', () => engine.process(withSets(200, 'Check', [...a].reverse(), [])));
    assert.ok(outOfSteps(out), `${incremental}: ${JSON.stringify(out.decision)}`);
    // With room, the right answer: no Read had this set, and then one did.
    const roomy = new Engine({ schema: sets, policies, incremental, stepBudget: 5_000_000 });
    for (let i = 0; i < 150; i++) roomy.process(withSets(i, 'Read', [...a.slice(1), `"x${i}"`], []));
    assert.deepEqual(roomy.process(withSets(200, 'Check', [...a].reverse(), [])).decision, { allowed: true, rules: [0], errors: [] });
    roomy.process(withSets(201, 'Read', a, []));
    assert.deepEqual(roomy.process(withSets(202, 'Check', [...a].reverse(), [])).decision, { allowed: false, rules: [1], errors: [] });
  }
});

test('Cedar evaluation, policies considered and hierarchy walks are charged', () => {
  const schema = `namespace App { entity Group in [Group]; entity User in [Group]; entity Doc;
 action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { document: String } } }; }`;
  // The request brings a chain of 5000 groups; the policy asks whether the principal is under the last.
  const chain = Array.from({ length: 5000 }, (_, i) => `App::Group::"g${i}": {}${i + 1 < 5000 ? ` in [App::Group::"g${i + 1}"]` : ''}`).join(', ');
  const ev = parseTraceLine(`@1 scope(principal: App::User::"u", resource: App::Doc::"d") entities(App::User::"u": {} in [App::Group::"g0"], ${chain}) request_context(input: { document: "x" }) App::Action::"Read"::request(input: { document: "x" }, callerPrincipal: App::User::"u", callerResource: App::Doc::"d", requestId: "r")`);
  for (const policies of ['permit (principal in App::Group::"g4999", action, resource);', 'permit (principal, action, resource) when { principal in [App::Group::"g4999", App::Group::"nope"] };']) {
    assert.deepEqual(new Engine({ schema, policies }).process(ev).decision, { allowed: true, rules: [0], errors: [] });
    assert.ok(outOfSteps(new Engine({ schema, policies, stepBudget: 1000 }).process(ev)), policies);
  }
});

test('every policy considered and every expression node costs a step', () => {
  const policies = Array.from({ length: 200 }, (_, i) => `permit (principal, action, resource) when { context.input.document == "d${i}" || context.input.document like "*z${i}" };`).join('\n');
  const ev = request(1, 'Read', 'd7');
  assert.deepEqual(new Engine({ schema: docs, policies }).process(ev).decision, { allowed: true, rules: [7], errors: [] });
  for (const incremental of [true, false]) assert.ok(outOfSteps(new Engine({ schema: docs, policies, stepBudget: 150, incremental }).process(ev)));
});

// --- equality through member keys is the equality it replaces ------------------------------------

/** Cedar equality as it was before sets were compared through keys: member against member. */
function reference(a: Value, b: Value): boolean {
  if (typeof a !== 'object' || typeof b !== 'object') return a === b;
  switch (a.k) {
    case 'entity': return b.k === 'entity' && a.type === b.type && a.id === b.id;
    case 'set': return b.k === 'set' && a.items.every((x) => b.items.some((y) => reference(x, y))) && b.items.every((y) => a.items.some((x) => reference(x, y)));
    case 'record': return b.k === 'record' && a.fields.size === b.fields.size && [...a.fields].every(([k, v]) => b.fields.has(k) && reference(v, b.fields.get(k)!));
    case 'ip': return b.k === 'ip' && a.bits === b.bits && a.v === b.v && a.prefix === b.prefix;
    default: return a.k === b.k && a.v === (b as { v: bigint }).v;
  }
}
function rand(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function value(r: () => number, depth: number): Value {
  const pick = Math.floor(r() * (depth > 0 ? 11 : 8));
  const small = () => Math.floor(r() * 4);
  switch (pick) {
    case 0: return r() < 0.5;
    case 1: return ['', 'a', 'b', 'true', '1', 'a,b', '"a"'][Math.floor(r() * 7)]!;
    case 2: return { k: 'long', v: BigInt(small()) };
    case 3: return { k: 'entity', type: ['T', 'U'][small() % 2]!, id: ['a', 'b', 'T'][small() % 3]! };
    case 4: return { k: 'decimal', v: BigInt(small()) };
    case 5: return { k: 'duration', v: BigInt(small()) };
    case 6: return { k: 'datetime', v: BigInt(small()) };
    case 7: return { k: 'ip', v: BigInt(small()), prefix: 24 + (small() % 2), bits: r() < 0.5 ? 32 : 128 };
    case 8: case 9: return { k: 'set', items: Array.from({ length: Math.floor(r() * (r() < 0.3 ? 30 : 5)) }, () => value(r, depth - 1)) };
    default: return { k: 'record', fields: new Map(Array.from({ length: small() }, () => [['x', 'y', 'z'][small() % 3]!, value(r, depth - 1)] as [string, Value])) };
  }
}

test('equals, valueKey and memberKey agree with member-by-member equality on random values, with and without a budget', () => {
  const r = rand(7);
  let equal = 0, checked = 0;
  for (let n = 0; n < 6000; n++) {
    const a = value(r, 3);
    // Often a rearrangement or near copy of the same value, so that equal pairs are common.
    const b = r() < 0.5 ? value(r, 3) : variant(r, a);
    const want = reference(a, b);
    const budget = new Budget(1e9);
    assert.equal(equals(a, b), want);
    assert.equal(equals(b, a, budget), want);
    assert.equal(valueKey(a) === valueKey(b), want, `${valueKey(a)} ${valueKey(b)}`);
    assert.equal(memberKey(a, budget) === memberKey(b), want);
    checked++;
    if (want) equal++;
  }
  assert.ok(equal > checked / 10 && equal < checked, `${equal} of ${checked} pairs equal`);
});
/** `v` rearranged (still equal), or changed a little. */
function variant(r: () => number, v: Value): Value {
  if (typeof v !== 'object') return v;
  if (v.k === 'set') {
    const items = v.items.map((x) => variant(r, x)).reverse();
    if (items.length && r() < 0.4) items.push(items[0]!); // a repeated member changes nothing
    if (r() < 0.15) items.push(value(r, 1));
    if (items.length && r() < 0.1) items.pop();
    return { k: 'set', items };
  }
  if (v.k === 'record') return { k: 'record', fields: new Map([...v.fields].reverse().map(([k, x]) => [k, variant(r, x)] as [string, Value])) };
  return r() < 0.9 ? { ...v } : value(r, 0);
}

test('contains, containsAll and containsAny through member keys give what member-by-member search gives', () => {
  const schema = `namespace App { entity User; entity Doc;
 action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { a: Set<Long>, b: Set<Long>, x: Long } } }; }`;
  const policies = ['context.input.a.contains(context.input.x)', 'context.input.a.containsAll(context.input.b)', 'context.input.a.containsAny(context.input.b)', 'context.input.a == context.input.b']
    .map((c) => `permit (principal, action, resource) when { ${c} };`).join('\n');
  const engine = new Engine({ schema, policies, historyLimit: 100_000 });
  const r = rand(11);
  for (let n = 0; n < 400; n++) {
    const list = () => Array.from({ length: Math.floor(r() * (r() < 0.5 ? 6 : 40)) }, () => Math.floor(r() * 30));
    const a = list(), b = r() < 0.3 ? [...a].reverse() : r() < 0.5 ? a.filter(() => r() < 0.7) : list(), x = Math.floor(r() * 30);
    const input = `{ a: [${a.join(',')}], b: [${b.join(',')}], x: ${x} }`;
    const ev = parseTraceLine(`@${n} scope(principal: App::User::"m", resource: App::Doc::"d") request_context(input: ${input}) App::Action::"Read"::request(input: ${input}, callerPrincipal: App::User::"m", callerResource: App::Doc::"d", requestId: "r")`);
    const want = [a.includes(x), b.every((y) => a.includes(y)), b.some((y) => a.includes(y)), b.every((y) => a.includes(y)) && a.every((y) => b.includes(y))];
    assert.deepEqual(engine.process(ev).decision, { allowed: want.some(Boolean), rules: want.flatMap((w, i) => (w ? [i] : [])), errors: [] }, input);
  }
});

test('extension values from very long digit runs are refused as before, without converting them', () => {
  assert.deepEqual(extension('decimal', '0.5'), { k: 'decimal', v: 5000n });
  assert.deepEqual(extension('decimal', `-${'0'.repeat(5000)}12.25`), { k: 'decimal', v: -122500n }, 'leading zeros change nothing');
  assert.deepEqual(extension('decimal', '922337203685477.5807'), { k: 'decimal', v: 2n ** 63n - 1n });
  assert.throws(() => extension('decimal', '922337203685477.5808'), /invalid decimal/);
  assert.throws(() => extension('decimal', '-922337203685477.5809'), /invalid decimal/);
  assert.deepEqual(extension('decimal', '-922337203685477.5808'), { k: 'decimal', v: -(2n ** 63n) });
  assert.throws(() => timed(2000, 'a decimal of 300000 digits', () => extension('decimal', `${'9'.repeat(300_000)}.5`)), /invalid decimal/);
  assert.deepEqual(extension('duration', `${'0'.repeat(5000)}1s`), { k: 'duration', v: 1000n });
  assert.deepEqual(extension('duration', '-1d2h3m4s5ms'), { k: 'duration', v: -93784005n });
  assert.deepEqual(extension('duration', '9223372036854775807ms'), { k: 'duration', v: 2n ** 63n - 1n });
  assert.throws(() => extension('duration', '9223372036854775808ms'), /invalid duration/);
  assert.throws(() => timed(2000, 'a duration of 300000 digits', () => extension('duration', `${'9'.repeat(300_000)}s`)), /invalid duration/);
});
