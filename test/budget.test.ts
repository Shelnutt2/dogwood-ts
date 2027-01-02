/**
 * The step budget bounds a decision's work (security review, G-01): events
 * outside a window are not walked, comparing large sets is linear and
 * charged, and Cedar evaluation and hierarchy walks are charged too. The
 * reviewer's three reproducers, scaled down, each come back promptly.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUDGET_MESSAGE, Budget, DEFAULT_STEP_BUDGET, ERROR_STEPS, ROW_STEPS } from '../src/budget.ts';
import { Hierarchy, isIn } from '../src/cedar.ts';
import { CedarEvaluationError, DogwoodError, Engine, EngineLimitError, MemoryStore, parseTraceLine, type Event, type Options, type Outcome, type Value } from '../src/index.ts';
import { LIKE_CHARS_PER_STEP, equals, extension, likeMatcher, memberKey, valueKey } from '../src/values.ts';

const BUDGET = /evaluation step budget exceeded$/;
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

// --- the second pass of the security review: G-29 and G-39 -------------------------------------------

const roles = `namespace App { entity Group in [Group]; entity User in [Group]; entity Doc;
 action "Read", "Write" appliesTo { principal: [User], resource: [Doc], context: { input: { s: String } } };
 action "Any"; action "Edit" in ["Any"] appliesTo { principal: [User], resource: [Doc], context: { input: { s: String } } }; }`;
const asked = (s = 'x', action = 'Read'): Event =>
  parseTraceLine(`@5 scope(principal: App::User::"m", resource: App::Doc::"d") request_context(input: { s: "${s}" }) App::Action::"${action}"::request(input: { s: "${s}" }, callerPrincipal: App::User::"m", callerResource: App::Doc::"d", requestId: "r", sessionId: "s")`);
const inGroups = (ev: Event, groups: string[]): Event => {
  ev.entities.set('App::User::"m"', { attrs: new Map(), parents: groups.map((id) => ({ type: 'App::Group', id })) });
  return ev;
};
const many = (n: number, policy: (i: number) => string): string => Array.from({ length: n }, (_, i) => policy(i)).join('\n');

test('G-29: what an entity is a descendant of is worked out once a decision, whatever the number of `in` tests', () => {
  // The reviewer's shape: every policy asks `principal in` another role, and the principal is in many groups.
  const policies = many(2000, (i) => `permit (principal in App::Group::"role${i}", action, resource);`);
  const groups = [...Array.from({ length: 999 }, (_, i) => `team${i}`), 'role1999'];
  const engine = (stepBudget: number) => new Engine({ schema: roles, policies, stepBudget });
  // 2,000 policies, 2,000 lookups and the 1,000 edges above the principal, once: 5,000 steps, not 2,000,000.
  assert.deepEqual(engine(5000).process(inGroups(asked(), groups)).decision, { allowed: true, rules: [1999], errors: [] });
  assert.ok(outOfSteps(engine(4999).process(inGroups(asked(), groups))));
  // The same in a condition, and for a set of candidates: one lookup each.
  const inWhen = many(500, (i) => `permit (principal, action, resource) when { principal in App::Group::"role${i}" || principal in [App::Group::"a${i}", App::Group::"role1999"] };`);
  const conditions = new Engine({ schema: roles, policies: inWhen });
  const d = timed(1000, '500 policies with two `in` tests each', () => conditions.process(inGroups(asked(), groups)).decision!);
  assert.deepEqual([d.allowed, d.rules.length, d.errors], [true, 500, []]);
  // The defaults admit the role sets the reviewer found denied, each in well under a second.
  for (const [nPolicies, nGroups] of [[5000, 100], [10_000, 50], [2000, 250], [10_000, 1000]] as const) {
    const set = new Engine({ schema: roles, policies: many(nPolicies, (i) => `permit (principal in App::Group::"role${i}", action, resource);`) });
    const ev = inGroups(asked(), [...Array.from({ length: nGroups - 1 }, (_, i) => `team${i}`), `role${nPolicies - 1}`]);
    assert.deepEqual(timed(1000, `${nPolicies} policies, ${nGroups} groups`, () => set.process(ev)).decision, { allowed: true, rules: [nPolicies - 1], errors: [] });
  }
});

test('G-29: `in` through the remembered hierarchy is `in` by a walk, for every pair: cycles, entities nobody supplied, many parents', () => {
  const r = rand(29);
  for (let round = 0; round < 60; round++) {
    const n = 2 + Math.floor(r() * 14);
    const ids = Array.from({ length: n }, (_, i) => `e${i}`);
    // Parents at random, cycles and self-loops included; some entities name parents that are not in the data at all.
    const parents = new Map<string, string[]>();
    for (const id of ids) if (r() < 0.8) parents.set(id, Array.from({ length: Math.floor(r() * 4) }, () => (r() < 0.15 ? `ghost${Math.floor(r() * 3)}` : ids[Math.floor(r() * n)]!)));
    const up = (id: string): readonly string[] => parents.get(id) ?? [];
    const walk = (child: string, ancestor: string): boolean => {
      const seen = new Set([child]), todo = [child];
      while (todo.length) { const at = todo.pop()!; if (at === ancestor) return true; for (const p of up(at)) if (!seen.has(p)) { seen.add(p); todo.push(p); } }
      return false;
    };
    const budget = new Budget(1e9);
    const hierarchy = new Hierarchy(up, budget, undefined);
    const all = [...ids, 'ghost0', 'ghost1', 'ghost2', 'nobody'];
    for (const a of all) for (const b of all) assert.equal(hierarchy.isIn(a, b), walk(a, b), `${a} in ${b}, round ${round}`);
    // Asked again, every answer is a lookup: one step each (none when the two are the same entity), and no edge is followed twice.
    const before = budget.steps;
    for (const a of all) for (const b of all) hierarchy.isIn(a, b);
    assert.equal(budget.steps - before, all.length * (all.length - 1));
    // The one-question form, for a caller outside a decision, answers the same.
    for (const a of all) { const b = all[Math.floor(r() * all.length)]!; assert.equal(isIn(a, b, up), walk(a, b), `${a} in ${b}, asked alone`); }
  }
});

test('G-29: the engine answers `in` as before for action groups, for the entity itself and for entities the request did not supply', () => {
  const decide = (policies: string, ev: Event) => new Engine({ schema: roles, policies }).process(ev).decision!;
  const permit = (scope: string, when = '') => `permit (${scope})${when};`;
  // An action is in its group through the schema; a request supplies no entity for either.
  assert.deepEqual(decide(permit('principal, action in App::Action::"Any", resource'), asked('x', 'Edit')), { allowed: true, rules: [0], errors: [] });
  assert.deepEqual(decide(permit('principal, action in [App::Action::"Any", App::Action::"Write"], resource'), asked('x', 'Edit')), { allowed: true, rules: [0], errors: [] });
  assert.deepEqual(decide(`${permit('principal, action in App::Action::"Any", resource')}\n${permit('principal, action in [App::Action::"Read"], resource')}`, asked('x', 'Read')), { allowed: true, rules: [1], errors: [] });
  assert.deepEqual(decide(permit('principal, action, resource', ' when { action in App::Action::"Any" }'), asked('x', 'Edit')), { allowed: true, rules: [0], errors: [] });
  // The principal was not supplied: it is in itself and in nothing else.
  const alone = `${permit('principal in App::Group::"g"', '')}\n${permit('principal, action, resource', ' when { principal in principal && !(principal in App::Group::"g") && !(App::Group::"g" in principal) }')}`;
  assert.deepEqual(decide(alone, asked()), { allowed: true, rules: [1], errors: [] });
  // Supplied, in a group that is in a group nobody supplied. (A cycle in the supplied entities never reaches
  // a policy: the request is refused for it, as Cedar refuses it. The test above walks cycles.)
  const ev = inGroups(asked(), ['g']);
  ev.entities.set('App::Group::"g"', { attrs: new Map(), parents: [{ type: 'App::Group', id: 'top' }] });
  const cyclic = inGroups(asked(), ['g']);
  cyclic.entities.set('App::Group::"g"', { attrs: new Map(), parents: [{ type: 'App::Group', id: 'g' }] });
  assert.deepEqual(decide(permit('principal in App::Group::"g"'), cyclic), { allowed: false, rules: [], errors: ['entity conformance: transitive closure computation/enforcement error'] });
  assert.deepEqual(decide(`${permit('principal in App::Group::"top"')}\n${permit('principal in App::Group::"g"')}\n${permit('principal in App::Group::"other"')}\n${permit('principal == App::User::"m"')}`, ev), { allowed: true, rules: [0, 1, 3], errors: [] });
});

test('G-29: `like` is charged for what the match reads, and a long search runs out of steps in proportion', () => {
  const policies = (pattern: string, n = 1) => `permit (principal, action, resource);\n${many(n, (i) => `forbid (principal, action, resource) when { context.input.s like "${pattern}" && context.input.s == "p${i}" };`)}`;
  const long = 'a'.repeat(400_000);
  // The reviewer's patterns do not match, and no longer take pattern x input turns to say so.
  for (const pattern of [`*${'a'.repeat(50)}b`, `*${'a'.repeat(300)}b`, `*${'a'.repeat(2000)}b`, `*${'a'.repeat(300)}b*`]) {
    assert.deepEqual(timed(1000, pattern.slice(0, 12), () => new Engine({ schema: roles, policies: policies(pattern) }).process(asked(long))).decision, { allowed: true, rules: [0], errors: [] });
  }
  // One search between two wildcards reads the input once: a step for every 32 characters it reads, and one for every 256 of the input.
  const matcher = likeMatcher(`*${'a'.repeat(300)}b*`, []);
  const budget = new Budget(1e9);
  assert.equal(matcher(long, budget), false);
  assert.ok(budget.steps >= Math.floor(long.length / LIKE_CHARS_PER_STEP) && budget.steps <= Math.floor(long.length / LIKE_CHARS_PER_STEP) + Math.floor(long.length / 256) + 4, `${budget.steps} steps`);
  // However many pieces the pattern has, they are found left to right: the input is still read about once.
  const pieces = new Budget(1e9);
  assert.equal(likeMatcher(`*${'a*'.repeat(500)}b*`, [])(long, pieces), false);
  assert.ok(pieces.steps <= 2 * Math.floor(long.length / LIKE_CHARS_PER_STEP), `${pieces.steps} steps`);
  // So enough policies that each search a long input run out of steps, promptly.
  const searching = new Engine({ schema: roles, policies: policies(`*${'a'.repeat(300)}b*`, 200) });
  const question = asked(long);
  assert.ok(outOfSteps(timed(1500, '200 searches of 400,000 characters', () => searching.process(question))));
});

test('G-29: ordering the keys of a set of sets is charged, so comparing them cannot run long on one step a member', () => {
  const shared = 'p'.repeat(120);
  const set = (n: number): Value => ({ k: 'set', items: Array.from({ length: n }, (_, i) => `${shared}${i}`) });
  const budget = new Budget(1e9);
  valueKey(set(180), budget);
  // 180 members; 180 keys of about 125 characters, ordered: 8 comparisons deep, each reading both keys.
  assert.ok(budget.steps >= 180 + Math.floor(180 * 122 / 256) * 8, `${budget.steps} steps`);
  // A key of short members costs what it did: a step a member.
  const small = new Budget(1e9);
  valueKey({ k: 'set', items: [1n, 2n, 3n].map((v) => ({ k: 'long', v })) }, small);
  assert.equal(small.steps, 3);
});

test('G-29: a limit ends the decision at the policy that met it, and a policy that ends in an error is charged for it', () => {
  // 3,000 policies after one that runs out of steps: one error, not 3,001, and no time spent raising them.
  const after = `forbid (principal, action, resource) when { context.input.s like "*${'a'.repeat(300)}b*" };\n${many(3000, (i) => `permit (principal, action, resource) when { context.input.s == "p${i}" };`)}`;
  const limited = new Engine({ schema: roles, policies: after, stepBudget: 1000 });
  const d = timed(1000, 'the policies after the limit', () => limited.process(asked('a'.repeat(400_000)))).decision!;
  assert.deepEqual([d.allowed, d.rules, d.code, d.errors], [false, [], 'step-budget', [`policy 0: ${BUDGET_MESSAGE}`]]);
  // Every policy overflows. Each costs its few nodes and ERROR_STEPS more.
  const failing = (n: number) => `permit (principal, action, resource);\n${many(n, (i) => `forbid (principal, action, resource) when { ${i + 1} + 9223372036854775807 > 0 };`)}`;
  for (const onPolicyError of ['deny', 'skip'] as const) {
    const few = new Engine({ schema: roles, policies: failing(10), onPolicyError }).process(asked()).decision!;
    assert.deepEqual([few.allowed, few.rules, few.code, few.errors.length], onPolicyError === 'skip' ? [true, [0], undefined, 10] : [false, [], undefined, 10]);
    // 10 failing policies fit in 1 + 10 * (6 + ERROR_STEPS) steps and not in fewer than 10 * ERROR_STEPS.
    assert.equal(new Engine({ schema: roles, policies: failing(10), onPolicyError, stepBudget: 1 + 10 * (6 + ERROR_STEPS) }).process(asked()).decision!.code, undefined);
    const short = new Engine({ schema: roles, policies: failing(10), onPolicyError, stepBudget: 10 * ERROR_STEPS }).process(asked()).decision!;
    assert.deepEqual([short.allowed, short.rules, short.code], [false, [], 'step-budget']);
    assert.equal(short.errors.at(-1)!.endsWith(BUDGET_MESSAGE), true);
    // Under the default budget a request that makes 20,000 policies fail is out of steps, whatever `onPolicyError` says, and soon.
    const engine = new Engine({ schema: roles, policies: failing(20_000), onPolicyError });
    const all = timed(2000, '20,000 failing policies', () => engine.process(asked())).decision!;
    assert.deepEqual([all.allowed, all.rules, all.code], [false, [], 'step-budget']);
    assert.ok(all.errors.length < 20_000);
  }
});

test('G-39: the budget error says what ran out, for a decision with no temporal condition too, and keeps its code', () => {
  const d = new Engine({ schema: roles, policies: many(50, (i) => `permit (principal in App::Group::"role${i}", action, resource);`), stepBudget: 20 }).process(inGroups(asked(), ['team'])).decision!;
  assert.deepEqual([d.allowed, d.rules, d.code], [false, [], 'step-budget']);
  assert.equal(d.errors.length, 1);
  assert.match(d.errors[0]!, /^policy \d+: evaluation step budget exceeded$/);
  assert.doesNotMatch(d.errors[0]!, /temporal/);
  assert.equal(BUDGET_MESSAGE, 'evaluation step budget exceeded');
});

// --- what the benchmark found: a count of distinct values costs what its window holds ----------------

test('a count of distinct values is reported as enumerating, and each row it collects is charged, by both evaluators', () => {
  const P = 'App::Action::"Read"::request';
  const permit = 'permit (principal, action, resource);';
  const distinct = `${permit}\nforbid (principal, action == App::Action::"Write", resource) when temporal { count_distinct_within(k, 1h, ${P}{ input.document: k }) > 1000000 };`;
  const calls = `${permit}\nforbid (principal, action == App::Action::"Write", resource) when temporal { count_within(1h, ${P}{ }) > 1000000 };`;
  // The plan says which is which: a count of calls is read off the index, a count of distinct values reads its window.
  const plan = (policies: string) => new Engine({ schema: docs, policies }).plan();
  assert.deepEqual(plan(calls).summary, { conditions: 1, indexed: 1, enumerating: 0, partial: 0, rescan: 0 });
  assert.deepEqual(plan(calls).conditions[0]!.operators.map((o) => o.access), ['range-count']);
  assert.deepEqual(plan(distinct).summary, { conditions: 1, indexed: 0, enumerating: 1, partial: 0, rescan: 0 });
  const enumerating = plan(distinct).conditions[0]!;
  assert.deepEqual([enumerating.mode, enumerating.operators.map((o) => o.access)], ['enumerating', ['seek', 'enumerate']]);
  assert.match(enumerating.reason, /one aggregate reads all of it that is in the window: a count of distinct values reads every matching event in its window/);

  // 2,000 reads of 50 documents in the window. Each is a row: its node and ROW_STEPS more, whoever collects it.
  const N = 2000;
  const steps = (policies: string, options: Partial<Options>): number => {
    let least = 0, most = 2_000_000;
    const store = new MemoryStore();
    const loader = new Engine({ schema: docs, policies, ...options, store });
    for (let i = 0; i < N; i++) loader.process(request(i, 'Read', `doc${i % 50}`));
    // The fewest steps the decision fits in, by bisection. (Each try records its Write: one more event the rescan looks at.)
    while (most - least > 1) {
      const mid = (least + most) >> 1;
      if (outOfSteps(new Engine({ schema: docs, policies, ...options, stepBudget: mid, store }).process(request(N, 'Write', 'x')))) least = mid; else most = mid;
    }
    return most;
  };
  const indexed = steps(distinct, {}), rescanned = steps(distinct, { incremental: false });
  assert.ok(indexed >= N * (1 + ROW_STEPS) && indexed <= N * (1 + ROW_STEPS) + 20, `${indexed} steps from the index`);
  // The rescan also looks at each event once to see that the window is in order.
  assert.ok(rescanned >= indexed && rescanned <= indexed + N + 60, `${rescanned} steps rescanning`);
  // The count of calls from the index does not depend on the window.
  assert.ok(steps(calls, {}) <= 10);
});
