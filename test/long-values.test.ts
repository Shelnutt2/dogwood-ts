/**
 * Work on a value whose size an event chose is done once a decision or
 * charged by that size (security review, G-41: reading an entity cost time in
 * proportion to its id, and one step, so 20,000 policies that read a
 * principal with an id of 300,000 characters took 23 seconds to an allow).
 *
 * The first test is the guard: a long value in every place an event can hold
 * one, under every operator that reads it (bench/lib/long-values.ts makes the
 * cases), each decided under the default options within a bound on processor
 * time. The rest hold what replaced the work to what it replaced: an entity
 * is still its type and id, a call is still one call for each distinct list of
 * arguments, and nothing is remembered from one decision to the next.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LONG, longValues } from '../bench/lib/long-values.ts';
import { Budget, KEY_PER_STEP, TEXT_PER_STEP } from '../src/budget.ts';
import { Hierarchy } from '../src/cedar.ts';
import { Engine, entity, long, parseTraceLine, type Event, type Options, type Outcome, type Value } from '../src/index.ts';
import { HASHED_CHARS, TextMap, TextSet } from '../src/text-map.ts';
import { uid } from '../src/values.ts';

/** Processor time of `f`, in milliseconds. */
function cpu(f: () => void): number {
  const before = process.cpuUsage();
  f();
  const used = process.cpuUsage(before);
  return (used.user + used.system) / 1000;
}
/** The steps `f`'s decision is charged. */
function steps(f: () => void): number {
  const charge = Budget.prototype.charge;
  let last: Budget | undefined;
  Budget.prototype.charge = function (n) { last = this; charge.call(this, n); };
  try { f(); } finally { Budget.prototype.charge = charge; }
  return last?.steps ?? 0;
}

/**
 * What a decision may take: what is done once for each value the event holds,
 * and a time for each step it is charged. Both are generous. Measured
 * (docs/incremental.md), the first is at most 26 ms and the second at most
 * 0.25 microseconds for these cases; a read that costs its value's length unaccounted takes
 * hundreds of milliseconds here.
 */
const ONCE_MS = 100;
const STEP_MS = 0.001;

test('G-41: no case of a long value read many times takes longer than what it holds and what it is charged allow', () => {
  const over: string[] = [];
  for (const c of longValues(LONG, 400)) {
    const engine = new Engine({ schema: c.schema, policies: c.policies, ...c.options });
    const trace = c.trace(), last = trace.pop()!;
    for (const ev of trace) assert.equal(engine.process(ev).recorded, true, `${c.name}: a history event was refused`);
    let outcome: Outcome | undefined;
    const decide = (): void => { outcome = engine.process(last); };
    let ms = cpu(decide);
    assert.ok(outcome!.recorded && outcome!.decision, `${c.name}: refused (${outcome!.reason}), so nothing was measured`);
    const code = outcome!.decision!.code;
    assert.ok(code === undefined || code === 'step-budget', `${c.name}: ${code}`);
    const allowed = ONCE_MS + steps(decide) * STEP_MS;
    // A first decision is slower than the next, and a busy machine slower than an idle one: the best of several is the work's own time.
    for (let i = 0; i < 9 && ms > allowed; i++) ms = Math.min(ms, cpu(decide));
    if (ms > allowed) over.push(`${c.name}: ${ms.toFixed(0)} ms of processor time, where ${allowed.toFixed(0)} is allowed`);
  }
  assert.deepEqual(over, []);
});

const schema = `namespace App {
  entity Group in [Group] { level: Long }; entity User in [Group] { level: Long, boss: Group } tags String; entity Doc;
  action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { s: String, g: Group, ss: Set<String> } } };
}`;
const request = (who: string, input = '{ s: "x", g: App::Group::"g", ss: [] }'): Event =>
  parseTraceLine(`@5 scope(principal: App::User::${JSON.stringify(who)}, resource: App::Doc::"d") request_context(input: ${input}) App::Action::"Read"::request(input: ${input}, callerPrincipal: App::User::${JSON.stringify(who)}, callerResource: App::Doc::"d", requestId: "r")`);
const user = (level: bigint, boss: string, parents: string[]) => ({ attrs: new Map<string, Value>([['level', long(level)], ['boss', entity('App::Group', boss)]]), parents: parents.map((id) => ({ type: 'App::Group', id })) });
const group = (level: bigint) => ({ attrs: new Map<string, Value>([['level', long(level)]]), parents: [] });

test('G-41: an entity is its type and id, whatever object names it and whatever its id holds', () => {
  const budget = new Budget(1e9);
  const ids = ['', 'a', 'A', 'a ', '"', '\\', '\\"', 'a"::"b', '::', '\n', '\u0000', '\u00e9', 'e\u0301', '\ud800', '\\ud800', '\udc00', '\ud83d\ude00', 'x'.repeat(20_000), `${'x'.repeat(19_999)}y`, 'x'.repeat(HASHED_CHARS), 'x'.repeat(HASHED_CHARS + 1)];
  const all = ['T', 'N::T', 'T::U'].flatMap((type) => ids.map((id) => ({ type, id })));
  const entities = new Map(all.map((e, i) => [uid(e), { attrs: new Map<string, Value>([['n', long(BigInt(i))]]), parents: [], tags: undefined }]));
  const h = new Hierarchy(() => [], budget, entities);
  all.forEach((e, i) => {
    for (const same of [e, { ...e }, { type: e.type, id: e.id.split('').join('') }]) assert.deepEqual(h.attrs(same)?.get('n'), long(BigInt(i)));
    for (const [j, other] of all.entries()) {
      assert.equal(h.within({ ...e }, [other]), i === j, `${JSON.stringify(e)} in ${JSON.stringify(other)}`);
      assert.equal(h.withinNamed(e, uid(other)), i === j);
    }
  });
  assert.equal(h.attrs({ type: 'T', id: 'nobody' }), undefined);
  // A view that was not given the entities does not answer that there are none.
  assert.throws(() => new Hierarchy(() => [], budget, undefined).attrs({ type: 'T', id: 'a' }), /without the entities/);
});

test('G-41: a uid is built, and charged for, once for each object that names the entity', () => {
  const id = 'u'.repeat(64_000), budget = new Budget(1e9);
  const who = { type: 'T', id }, parent = uid({ type: 'G', id });
  const h = new Hierarchy((x) => (x === uid(who) ? [parent] : []), budget, new Map([[uid(who), { attrs: new Map(), parents: [], tags: new Map<string, Value>([['k', 'v']]) }]]));
  h.attrs(who);
  assert.equal(budget.steps, Math.floor((id.length + 1) / KEY_PER_STEP));
  for (let i = 0; i < 100; i++) { h.attrs(who); assert.equal(h.tag(who, 'k'), 'v'); }
  assert.equal(budget.steps, Math.floor((id.length + 1) / KEY_PER_STEP), 'read again, by the same object');
  // The walk reads the parent's uid once; each `in` after that is a lookup.
  const before = budget.steps;
  h.withinNamed(who, 'G::"g"');
  assert.equal(budget.steps - before, 1 + 1 + Math.floor(parent.length / KEY_PER_STEP));
  for (let i = 0; i < 10; i++) h.withinNamed(who, 'G::"g"');
  assert.equal(budget.steps - before, 1 + 1 + Math.floor(parent.length / KEY_PER_STEP) + 10);
  // A tag's key is the request's too.
  const long_ = new Budget(1e9), t = new Hierarchy(() => [], long_, new Map([['T::"a"', { attrs: new Map(), parents: [], tags: new Map<string, Value>([['k'.repeat(10_000), 'v']]) }]]));
  assert.equal(t.tag({ type: 'T', id: 'a' }, 'k'.repeat(10_000)), 'v');
  assert.equal(long_.steps, Math.floor(10_000 / TEXT_PER_STEP));
});

const levels = `permit (principal, action, resource) when { principal.level == 1 && principal in App::Group::"a" && principal.boss.level == 1 };
permit (principal in App::Group::"b", action, resource) when { principal.level == 2 && principal.boss.level == 2 };`;
const asked = (level: bigint): Event => {
  const ev = request('m');
  ev.entities.set('App::User::"m"', user(level, 'boss', [level === 1n ? 'a' : 'b']));
  ev.entities.set('App::Group::"boss"', group(level));
  return ev;
};

test('G-41: what a decision knows of an entity ends with it', async () => {
  // One engine, one principal, whose attributes and groups differ from request to request.
  for (const incremental of [true, false]) {
    const engine = new Engine({ schema, policies: levels, incremental });
    for (const level of [1n, 2n, 1n, 2n]) assert.deepEqual(engine.process(asked(level)).decision, { allowed: true, rules: [Number(level) - 1], errors: [] });
    assert.deepEqual((await Promise.all([1n, 2n, 3n, 2n].map((level) => engine.processAsync(asked(level))))).map((o) => o.decision!.rules), [[0], [1], [], [1]]);
    // The caller's own event, changed and sent again.
    const ev = asked(1n);
    assert.deepEqual(engine.process(ev).decision!.rules, [0]);
    (ev.entities.get('App::User::"m"') as { attrs: Map<string, Value> }).attrs.set('level', long(2n));
    assert.deepEqual(engine.process(ev).decision!.rules, []);
  }
  // Decisions that wait for a provider and start over, several at once.
  const waiting = new Engine({ schema, policies: levels.replaceAll('when {', 'when { Risk::Ok(context.input.s) &&'), ...provided(async () => { await new Promise((r) => setTimeout(r, 5)); return true; }) });
  assert.deepEqual((await Promise.all([1n, 2n, 3n, 1n].map((level) => waiting.processAsync(asked(level))))).map((o) => o.decision!.rules), [[0], [1], [], [0]]);
});

/** `Risk::Ok` of one argument of the type `param`, and `Risk::Of` of two. */
function provided(evaluate: (...args: unknown[]) => unknown, param: object = { paramType: 'string' }, mode: 'all' | 'reached' = 'reached'): Partial<Options> {
  const bool = { paramType: 'bool' };
  return { providers: { evaluation: mode, declarations: { availableProviders: { 'Risk::Ok': { argumentTypes: [param], outputType: bool }, 'Risk::Of': { argumentTypes: [param, param], outputType: bool } } }, implementations: { 'Risk::Ok': { evaluate }, 'Risk::Of': { evaluate } } } } as Partial<Options>;
}

test('a provider is called once for each distinct list of arguments, however the calls are written', () => {
  const calls: unknown[][] = [];
  const evaluate = (...args: unknown[]): boolean => { calls.push(args.slice(0, -1)[0] as unknown[]); return true; };
  const strings = { paramType: 'set', items: { paramType: 'string' } };
  const run = (conditions: string[], input: string, param?: object): unknown[][] => {
    calls.length = 0;
    const policies = conditions.map((c) => `permit (principal, action, resource) when { ${c} };`).join('\n');
    for (const mode of ['reached', 'all'] as const) {
      const before = calls.length;
      const d = new Engine({ schema, policies, ...provided(evaluate, param, mode) }).process(request('m', input)).decision!;
      assert.deepEqual(d.errors, []);
      assert.equal(d.rules.length, conditions.length);
      if (mode === 'all') assert.deepEqual(calls.slice(before), calls.slice(0, before), 'the two modes make the same calls');
    }
    return calls.slice(0, calls.length / 2);
  };
  // A literal and a field with one value are one argument; two orders of two arguments are two calls.
  assert.deepEqual(run(['Risk::Ok(context.input.s)', 'Risk::Ok("x")', 'Risk::Ok(context.input.s)', 'Risk::Of(context.input.s, "y")', 'Risk::Of("y", "x")', 'Risk::Of("x", "y")'], '{ s: "x", g: App::Group::"g", ss: [] }'), [['x'], ['x', 'y'], ['y', 'x']]);
  // A set written in a policy and a set of the request that hold the same list are one argument; another order is another list.
  assert.deepEqual(run(['Risk::Ok([context.input.s, "y"])', 'Risk::Ok(context.input.ss)', 'Risk::Ok(["y", "x"])', 'Risk::Ok(["x", "y"])'], '{ s: "x", g: App::Group::"g", ss: ["x", "y"] }', strings), [[['x', 'y']], [['y', 'x']]]);
  // Texts that could be mistaken for one another when they are joined.
  assert.deepEqual(run(['Risk::Ok(["a,b"])', 'Risk::Ok(["a", "b"])', 'Risk::Ok(["a\\",\\"b"])', 'Risk::Ok(["0"])', 'Risk::Ok(["null"])', 'Risk::Ok([""])'], '{ s: "x", g: App::Group::"g", ss: [] }', strings).length, 6);
});

test('a provider\'s failure is reported once, and its reason is cut where it is as long as an argument', () => {
  const evaluate = (args: readonly unknown[]): boolean => { throw new Error(`no answer for ${String(args[0])}`); };
  const s = 'v'.repeat(50_000);
  const policies = ['context.input.s', 'context.input.s', '"short"'].map((a) => `permit (principal, action, resource) when { Risk::Ok(${a}) };`).join('\n') + '\npermit (principal, action, resource) when { principal.level == 1 };';
  const d = new Engine({ schema, policies, ...provided(evaluate as never) }).process(request('m', `{ s: "${s}", g: App::Group::"g", ss: [] }`)).decision!;
  assert.equal(d.allowed, false);
  assert.equal(d.errors.length, 3, 'two distinct failures, and the error that is not one');
  assert.ok(d.errors[0]!.startsWith('provider `Risk::Ok` failed: no answer for vvv') && d.errors[0]!.endsWith(`... (${'provider `Risk::Ok` failed: no answer for '.length + s.length} characters)`) && d.errors[0]!.length < 2100, d.errors[0]!.slice(-60));
  assert.deepEqual(d.errors.slice(1), ['provider `Risk::Ok` failed: no answer for short', "policy 3: no attribute 'level'"]);
});

test('TextMap is a Map, for keys short and long, alike and nested', () => {
  const lengths = [0, 1, 8192, HASHED_CHARS, HASHED_CHARS + 1, 2 * 8192, 2 * 8192 + 1, 3 * 8192, 50_000];
  const keys = lengths.flatMap((n) => ['a', 'b'].flatMap((c) => ['', 'x', 'y'].map((end) => c.repeat(Math.max(0, n - end.length)) + end)));
  const map = new Map<string, number>(), text = new TextMap<number>(), set = new TextSet(), had = new Set<string>();
  const check = (): void => { assert.equal(text.size, map.size); for (const k of keys) { assert.equal(text.get(k), map.get(k)); assert.equal(text.has(k), map.has(k)); } };
  check();
  for (const [i, k] of [...keys, ...keys].entries()) {
    if (i % 5 === 3) continue;
    map.set(k, i); text.set(k, i);
    assert.equal(set.add(k), !had.has(k));
    had.add(k);
    assert.equal(set.size, had.size);
    if (i % 9 === 0) check();
  }
  check();
});
