/**
 * Nesting limits (src/limits.ts) and the linear-time guarantees that go with
 * them. Every input kind is tried 100,000 deep: it must raise a DogwoodError,
 * promptly, and never a RangeError from the JavaScript stack. The thresholds
 * are the reference's (dogwood 1.3.0): the "deepest accepted" numbers in
 * depth-shapes.ts are what the reference accepts too, and the cases recorded
 * from it are in test/validator-cases/ (the `limits` families).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DogwoodError, Engine, parseTrace, parseTraceLine, type Event, type Options, type Value } from '../src/index.ts';
import { unvalidated } from '../src/internal/unvalidated.ts';
import { MAX_DEPTH, MAX_SCHEMA_NESTING } from '../src/limits.ts';

/** `log_parse::MAX_VALUE_DEPTH`, as src/trace.ts has it. */
const MAX_VALUE_DEPTH = 128;
import { parse } from '../src/parser.ts';
import { parseEventSchema, parseSchema } from '../src/schema.ts';
import { equals, valueKey, likeMatcher, long } from '../src/values.ts';
import { P, POLICY_SHAPES, cedar, nest, temporal } from './depth-shapes.ts';

const DEEP = 100_000;
/** Generous: the point is "not a hang", and CI machines are slow. Each of these takes a few milliseconds. */
const PROMPT_MS = 5_000;

const schema = `
namespace Ops {
  entity Agent in [Agent] { level: Long, name: String, tags: Set<String> };
  entity Gateway;
  type Numbers = Set<Long>;
  action "Pay" appliesTo { principal: [Agent], resource: [Gateway], context: { input: { invoice: String, amount: Long } } };
}`;
/** Run `f`; it must throw a DogwoodError matching `pattern`, within the time bound. */
function refused(f: () => unknown, pattern: RegExp, what: string): void {
  const start = performance.now();
  assert.throws(f, (e: unknown) => {
    assert.ok(e instanceof DogwoodError, `${what}: expected a DogwoodError, got ${(e as Error)?.constructor?.name}: ${(e as Error)?.message}`);
    assert.match(e.message, pattern, what);
    return true;
  }, what);
  const ms = performance.now() - start;
  assert.ok(ms < PROMPT_MS, `${what}: took ${ms.toFixed(0)} ms`);
}
const load = (policies: string, extra: Partial<Options> = {}) => new Engine({ policies, schema, ...extra });

// ---------------------------------------------------------------- policies

test(`a policy nested ${DEEP} deep raises a DogwoodError, whatever the construct`, () => {
  for (const [name, build] of POLICY_SHAPES) refused(() => parse(build(DEEP)), /nest|depth|limit/, name);
  // Unbalanced input: the limit is hit before the missing bracket is.
  refused(() => parse(cedar('('.repeat(DEEP))), /nest/, 'open parentheses only');
  refused(() => parse(cedar('['.repeat(DEEP))), /nest/, 'open brackets only');
  refused(() => parse(cedar('{'.repeat(DEEP))), /nest/, 'open braces only');
  refused(() => parse(cedar('if '.repeat(DEEP))), /nest/, 'if only');
  refused(() => parse(temporal('formerly within 1h ('.repeat(DEEP))), /nest/, 'formerly only');
  refused(() => parse(temporal('!'.repeat(DEEP))), /./, 'temporal ! only');
});

test('the limit is the reference\'s: the deepest policy it accepts parses, one past the limit does not', () => {
  for (const [name, build, deepest] of POLICY_SHAPES) {
    assert.doesNotThrow(() => parse(build(deepest)), `${name} at ${deepest}`);
    refused(() => parse(build(MAX_DEPTH + 2)), /nest|depth|limit/, `${name} at ${MAX_DEPTH + 2}`);
  }
});

test('the same limits hold when the engine loads the policies, with and without validation', () => {
  // Every third shape at full depth (lexing megabytes of input is most of this file's run time), all of them at 2,000.
  POLICY_SHAPES.forEach(([name, build], i) => {
    const n = i % 3 === 0 ? DEEP : 2_000;
    refused(() => load(build(n)), /nest|depth|limit/, name);
    refused(() => unvalidated(() => load(build(n))), /nest|depth|limit/, `${name}, validation off`);
  });
});

test('macro bodies and macro libraries are bounded like policies', () => {
  refused(() => parse(`def cedar deep() { ${nest('(', 'true', ')', DEEP)} };`), /nest/, 'cedar macro body');
  refused(() => parse(`def temporal deep() { ${nest('formerly within 1h (', P, ')', DEEP)} };`), /nest/, 'temporal macro body');
  refused(() => parse(`def temporal deep() { ${'!'.repeat(DEEP)}${P} };`), /./, 'temporal macro body of !');
  refused(() => load(cedar('true'), { macros: `def cedar deep() { ${'!'.repeat(DEEP)}true };` }), /nest|limit/, 'macro library');
});

test('a tree that is only deep once macros are expanded is refused after expansion', () => {
  // Each call is shallow as written; the expansion nests the argument 20 levels inside the body, twice over.
  const wrap = `def cedar wrap(?x) { ${nest('(true && ', '?x', ')', 20)} };`;
  const src = `${wrap}\n${cedar(`wrap(${nest('(true && ', 'true', ')', 20)})`)}`;
  assert.doesNotThrow(() => parse(src), 'parses: nothing written is deeper than the limit');
  refused(() => load(src), /macro expansion nested deeper than the limit of 32/, 'expansion');
});

test('nested macro calls parse and expand in linear time', () => {
  // A call argument is tried as a condition, then as a term: without memoization each level doubled the work
  // (20 levels took 9 seconds to parse, and as long again to expand).
  const def = 'def temporal f(?p) { formerly within 1h ?p };';
  const start = performance.now();
  const src = `${def}\n${temporal(nest('f(', P, ')', 28))}`;
  parse(src);
  load(src);
  const ms = performance.now() - start;
  assert.ok(ms < PROMPT_MS, `28 nested calls took ${ms.toFixed(0)} ms`);
  const eventSchema = 'decision event <A>::request { ...inputs(A) }';
  const e = new Engine({ policies: `${def}\n${temporal(nest('f(', P, ')', 3))}`, schema, eventSchema });
  const at = (ts: number) => parseTraceLine(`@${ts} scope(principal: Ops::Agent::"a", resource: Ops::Gateway::"g") request_context(input: { invoice: "i", amount: 1 }) Ops::Action::"Pay"::request(input: { invoice: "i", amount: 1 })`);
  assert.equal(e.process(at(0)).decision?.allowed, true, 'formerly includes now, three times over');
});

test('a macro call with thousands of arguments is read in time linear in their number', () => {
  // Each argument is tried as a condition, then as a term, and a failed try is an exception: the cost per
  // argument must not grow with the number of arguments. The calls are refused (the macro takes one argument).
  const def = 'def temporal f(?p) { formerly within 1h ?p };';
  const cpu = (n: number, arg: string): number => {
    const src = `${def}\n${temporal(`f(${P}${`, ${arg}`.repeat(n)})`)}`;
    const start = process.cpuUsage();
    refused(() => load(src), /takes 1 argument/, `${n} arguments ${arg}`);
    const used = process.cpuUsage(start);
    return (used.user + used.system) / 1000;
  };
  for (const arg of ['c', '0', '"s"', 'in']) {
    cpu(1_000, arg);
    const small = cpu(5_000, arg), large = cpu(20_000, arg);
    // Four times the arguments: four times the processor time, with room for a busy machine; quadratic would be sixteen.
    assert.ok(large < 9 * Math.max(small, 20), `${arg}: ${small.toFixed(0)} ms for 5,000 arguments, ${large.toFixed(0)} ms for 20,000`);
  }
  const two = (type: string) => `def temporal g(?n, ?p) { exists ($x: ${type}). ($x == ?n && formerly within 1h ?p) };`;
  for (const arg of ['7', 'context.input.amount']) load(`${two('Long')}\n${temporal(`g(${arg}, ${P})`)}`);
  for (const arg of ['"s"', 'context.input.invoice']) load(`${two('String')}\n${temporal(`g(${arg}, ${P})`)}`);
  refused(() => load(`${two('Long')}\n${temporal(`g("s", ${P})`)}`), /./, 'a string argument is still a string');
});

// ---------------------------------------------------------------- schemas

test(`a schema nested ${DEEP} deep raises a DogwoodError`, () => {
  const action = (type: string) => `entity E; action "a" appliesTo { principal: [E], resource: [E], context: { input: { v: ${type} } } };`;
  refused(() => parseSchema(action(nest('Set<', 'Long', '>', DEEP))), /nest/, 'nested Set<>');
  refused(() => parseSchema(action(nest('{ a: ', 'Long', ' }', DEEP))), /nest/, 'nested records');
  refused(() => parseSchema(nest('namespace N { ', 'entity E;', ' }', DEEP)), /nest|namespace/, 'nested namespaces');
  refused(() => parseSchema(`entity E ${nest('{ a: ', 'Long', ' }', DEEP)};`), /nest/, 'entity attributes');
  refused(() => parseSchema('entity E in ' + '['.repeat(DEEP)), /nest/, 'open brackets only');
  refused(() => parseSchema(`type T = ${'Set<'.repeat(DEEP)}`), /nest/, 'open angle brackets only');
  assert.doesNotThrow(() => parseSchema(action(nest('Set<', 'Long', '>', MAX_SCHEMA_NESTING - 4))), 'just under the limit');
});

const engineOver = (schemaText: string, more: Partial<Options> = {}) => new Engine({ schema: schemaText, policies: 'permit (principal, action, resource);', ...more });

test('a common type that is recursive is refused; one that fans out is shared, not copied', () => {
  const uses = (t: string) => `entity E; action "a" appliesTo { principal: [E], resource: [E], context: { input: { v: ${t} } } };`;
  refused(() => parseSchema(`type A = { next: A }; ${uses('A')}`), /cycle in common type references/, 'self-reference');
  refused(() => parseSchema(`type A = Set<B>; type B = { a: A }; ${uses('A')}`), /cycle in common type references/, 'mutual recursion');
  refused(() => parseSchema(`type A = A; ${uses('A')}`), /cycle in common type references/, 'an alias of itself');
  // Forty lines of schema, 2^40 attributes once every name is followed. The schema is forty types, and is read as
  // forty (copying each use took 2^n steps: 18 lines took five seconds, 40 ran out of memory).
  let fanout = 'type T0 = Long;\n';
  for (let i = 1; i <= 40; i++) fanout += `type T${i} = { a: T${i - 1}, b: T${i - 1} };\n`;
  const start = performance.now();
  parseSchema(fanout + uses('T40'));
  // What an event schema spreads is bounded, as in the reference (`derive::MAX_RECORD_NODES`).
  refused(() => engineOver(fanout + uses('T40')), /expands to more than 10000 fields/, 'exponential fan-out in a context');
  // An entity attribute is not spread: the reference loads this, in ten milliseconds, and so do we.
  const onEntity = `${fanout}entity E { v: T40 }; action "a" appliesTo { principal: [E], resource: [E] };`;
  engineOver(onEntity);
  // Comparing the type with itself, and printing it, walk it too: each pair of shared types is compared once,
  // and a diagnostic prints at most 1,000 nodes of a type (Cedar's `DISPLAY_NODE_BUDGET`).
  engineOver(onEntity, { policies: 'permit (principal, action, resource) when { principal.v == principal.v && principal.v.a == principal.v.b };' });
  assert.throws(() => engineOver(onEntity, { policies: 'permit (principal, action, resource) when { principal.v.a.a.a == 1 };' }), (e: unknown) => {
    assert.ok(e instanceof DogwoodError);
    assert.match(e.message, /the types Long and \{a: \{a: .*<truncated>,\} are not compatible/);
    assert.ok(e.message.length < 20_000, `a diagnostic of ${e.message.length} characters`);
    return true;
  });
  // Two types of the same shape declared separately: equal, and found equal without walking 2^40 pairs.
  let twin = 'type A0 = { a: Long, b: Long };\ntype B0 = { a: Long, b: Long };\n';
  for (let i = 1; i <= 40; i++) twin += `type A${i} = { a: A${i - 1}, b: A${i - 1} };\ntype B${i} = { a: B${i - 1}, b: B${i - 1} };\n`;
  engineOver(`${twin}entity E { v: A40, w: B40 }; action "a" appliesTo { principal: [E], resource: [E] };`, { policies: 'permit (principal, action, resource) when { principal.v == principal.w };' });
  assert.ok(performance.now() - start < PROMPT_MS, `${(performance.now() - start).toFixed(0)} ms`);
});

test('a type deep only through common types is bounded, and a chain of aliases is followed to any length', () => {
  const uses = (t: string) => `entity E { v: ${t} }; action "a" appliesTo { principal: [E], resource: [E] };`;
  const sets = (n: number) => { let text = 'type T0 = Long;\n'; for (let i = 1; i <= n; i++) text += `type T${i} = Set<T${i - 1}>;\n`; return text; };
  // Each declaration is shallow. The reference has no limit here; ours is 200 levels (README, "Nesting").
  engineOver(sets(100) + uses('T100'));
  refused(() => engineOver(sets(300) + uses('T300')), /type nesting is too deep/, '300 sets through common types');
  refused(() => engineOver(sets(DEEP) + uses(`T${DEEP}`)), /type nesting is too deep/, `${DEEP} sets through common types`);
  // An alias adds no level: 100,000 of them resolve to the type at the end, and are never mistaken for an entity type.
  const aliases = (n: number) => { let text = 'type T0 = Long;\n'; for (let i = 1; i <= n; i++) text += `type T${i} = T${i - 1};\n`; return text; };
  const start = performance.now();
  const s = parseSchema(aliases(DEEP) + uses(`T${DEEP}`));
  assert.deepEqual(s.types.get(`T${DEEP}`), { k: 'prim', name: 'Long' });
  assert.ok(performance.now() - start < PROMPT_MS, `${(performance.now() - start).toFixed(0)} ms`);
  // What an event schema spreads may alias through 64 common types, as in the reference (`derive::MAX_RECORD_DEPTH`).
  const inContext = (n: number) => `${aliases(n)}entity E; action "a" appliesTo { principal: [E], resource: [E], context: { input: { v: T${n} } } };`;
  engineOver(inContext(62));
  refused(() => engineOver(inContext(DEEP)), /aliases through more than 64 common types/, `${DEEP} aliases in a context`);
});

test('schema names that are properties of Object.prototype are just names', () => {
  for (const name of ['valueOf', 'constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const uses = `action "a" appliesTo { principal: [E], resource: [E], context: { input: { v: ${name} } } };`;
    refused(() => parseSchema(`entity E; ${uses}`), /failed to resolve type/, `${name}, undeclared`);
    const s = parseSchema(`entity E; entity ${name}; ${uses}`);
    const input = (s.actions.get('Action::"a"')!.context as { attrs: Map<string, { type: { attrs: Map<string, { type: unknown }> } }> }).attrs.get('input')!.type;
    assert.deepEqual(input.attrs.get('v')!.type, { k: 'ref', name, ns: '', resolved: true }, name);
  }
  refused(() => parse(temporal(`formerly within 1 constructor ${P}`)), /./, 'a window unit named constructor');
  refused(() => parseEventSchema('max_window = 1 constructor\nevent <A>::request { }'), /./, 'a cap unit named constructor');
  refused(() => parseEventSchema('max_window = 1 __proto__\nevent <A>::request { }'), /./, 'a cap unit named __proto__');
});

test('hostile schema text is read in linear time', () => {
  for (const hostile of ['"'.repeat(DEEP), '"\\'.repeat(DEEP), '?'.repeat(DEEP), '? '.repeat(DEEP), '//'.repeat(DEEP), `entity E { a${'?'.repeat(DEEP)}: Long };`]) {
    const start = performance.now();
    try { parseSchema(hostile); } catch (e) { assert.ok(e instanceof DogwoodError, `${(e as Error).constructor.name}: ${(e as Error).message}`); }
    const ms = performance.now() - start;
    assert.ok(ms < PROMPT_MS, `${JSON.stringify(hostile.slice(0, 12))}...: ${ms.toFixed(0)} ms`);
  }
});

test('a chain of 20,000 action groups, and an action in 50,000 groups, are followed without recursion', () => {
  const N = 20_000;
  const tail = 'appliesTo { principal: [E], resource: [E], context: { input: { n: Long } } }';
  let chain = 'entity E; action "a0";\n';
  for (let i = 1; i <= N; i++) chain += `action "a${i}" in ["a${i - 1}"]${i === N ? ` ${tail}` : ''};\n`;
  const line = (action: string) => parseTraceLine(`@1 scope(principal: E::"x", resource: E::"y") request_context(input: { n: 1 }) Action::"${action}"::request(input: { n: 1 }, callerPrincipal: E::"x", callerResource: E::"y", requestId: "r", sessionId: "s")`);
  for (const policies of [
    'permit (principal, action in [Action::"a0"], resource) when { context.input.n == 1 };',
    `permit (principal, action in [Action::"a0"], resource) when temporal { !(previous within 1h Action::"a${N}"::request{ input.n: 2 }) };`,
  ]) {
    const start = performance.now();
    const out = new Engine({ schema: chain, policies }).process(line(`a${N}`));
    assert.deepEqual([out.decision?.allowed, out.decision?.errors], [true, []], policies);
    assert.ok(performance.now() - start < PROMPT_MS * 2, `${(performance.now() - start).toFixed(0)} ms`);
  }
  const M = 50_000;
  let wide = 'entity E;\n';
  for (let i = 0; i < M; i++) wide += `action "g${i}";\n`;
  wide += `action "c" in [${Array.from({ length: M }, (_, i) => `"g${i}"`).join(', ')}] ${tail};`;
  const start = performance.now();
  const e = new Engine({ schema: wide, policies: `permit (principal, action in [Action::"g${M - 1}"], resource);` });
  assert.equal(e.process(line('c')).decision?.allowed, true);
  assert.ok(performance.now() - start < PROMPT_MS * 2, `${(performance.now() - start).toFixed(0)} ms`);
});

test(`an event schema nested ${DEEP} deep raises a DogwoodError`, () => {
  const ev = (type: string) => `decision event <A>::request { ...inputs(A), f: ${type} }`;
  refused(() => parseEventSchema(ev(nest('Set<', 'String', '>', DEEP))), /./, 'nested Set<> (an event field has no Set type: refused at the first)');
  refused(() => parseEventSchema(ev(nest('{ a: ', 'String', ' }', DEEP))), /nest/, 'nested records');
  refused(() => parseEventSchema('event <A>::request ' + '{'.repeat(DEEP)), /nest/, 'open braces only');
  refused(() => parseEventSchema('event <A>::request { f: ' + '('.repeat(DEEP)), /nest/, 'open parentheses only');
  assert.doesNotThrow(() => parseEventSchema(ev(nest('{ a: ', 'String', ' }', 8))));
  // The reference's limit is 32 brackets open at once: the declaration's braces are one, so 31 records inside one another is the most.
  assert.doesNotThrow(() => parseEventSchema(ev(nest('{ a: ', 'String', ' }', 31))), '31 nested records');
  refused(() => parseEventSchema(ev(nest('{ a: ', 'String', ' }', 32))), /nesting exceeds the maximum depth of 32/, '32 nested records');
});

// ---------------------------------------------------------------- provider declarations

test(`provider declarations nested ${DEEP} deep raise a DogwoodError where they are read, as text and as an object`, () => {
  const engine = (declarations: string | object) => new Engine({ schema, policies: 'permit (principal, action, resource);', providers: { declarations, implementations: {} } });
  const type = (d: number) => '{"paramType":"set","items":'.repeat(d) + '{"paramType":"string"}' + '}'.repeat(d);
  const decl = (more: string, out = '{"paramType":"string"}') => `{"availableProviders":{"P::F":{"argumentTypes":[],"outputType":${out}${more}}}}`;
  // The reference reads the file with serde_json, which refuses to enter the 128th nested array or object of a value it reads.
  refused(() => engine(decl('', type(DEEP))), /recursion limit exceeded/, 'an output type of nested sets');
  refused(() => engine(decl(`,"implementation":{"kind":"rhai","script":"1","x":${nest('[', '1', ']', DEEP)}}`)), /recursion limit exceeded/, 'an implementation holding nested arrays');
  refused(() => engine(decl(',"x":' + '['.repeat(DEEP))), /expected a value/, 'open brackets only');
  assert.doesNotThrow(() => engine(decl('', type(120))), 'a type nested 120 deep is within the limit');
  // A key nothing reads is skipped without recursion, at any depth: it loads or is refused, and never overflows the stack.
  for (const [what, text] of [
    ['nested arrays under a key nothing reads', decl(`,"x":${nest('[', '1', ']', DEEP)}`)],
    ['nested objects under a key nothing reads', decl(`,"x":${nest('{"a":', '1', '}', DEEP)}`)],
    ['nested arrays under an unknown top-level key', `{"zz":${nest('[', '1', ']', DEEP)}}`],
  ] as const) {
    const start = performance.now();
    try { engine(text); } catch (e) { assert.ok(e instanceof DogwoodError, `${what}: ${(e as Error)?.constructor?.name}: ${(e as Error)?.message}`); }
    assert.ok(performance.now() - start < PROMPT_MS, `${what}: took ${(performance.now() - start).toFixed(0)} ms`);
  }
  // The same declarations handed in as an object, built without recursion.
  let deepType: unknown = { paramType: 'string' };
  let deepList: unknown = 1;
  let deepMap: unknown = 1;
  for (let i = 0; i < DEEP; i++) { deepType = { paramType: 'set', items: deepType }; deepList = [deepList]; deepMap = { a: deepMap }; }
  const provider = (more: object) => ({ availableProviders: { 'P::F': { argumentTypes: [], outputType: { paramType: 'string' }, ...more } } });
  refused(() => engine(provider({ outputType: deepType })), /recursion limit exceeded/, 'an object: an output type of nested sets');
  refused(() => engine(provider({ x: deepList })), /recursion limit exceeded/, 'an object: nested arrays under a key nothing reads');
  refused(() => engine(provider({ x: deepMap })), /recursion limit exceeded/, 'an object: nested objects under a key nothing reads');
  refused(() => engine({ zz: deepList }), /recursion limit exceeded/, 'an object: nested arrays under an unknown top-level key');
});

test('max_window and max_horizon must fit a safe integer of seconds', () => {
  refused(() => parseEventSchema('max_window = 9007199254740993s\nevent <A>::request { }'), /max_window/, 'max_window');
  refused(() => parseEventSchema('max_horizon = 104249991375d\nevent <A>::request { }'), /max_horizon/, 'max_horizon');
  refused(() => parseEventSchema(`max_horizon = ${'9'.repeat(DEEP)}s\nevent <A>::request { }`), /max_horizon|range|integer/, 'a number of 100,000 digits');
});

test('many pins on one event are handled in linear time', () => {
  // As many as show it: at 4,000 pins a comparison of every pin with every other was still hidden by the work that is linear.
  const PINS = 32_768;
  let es = 'decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), ';
  for (let i = 0; i < PINS; i++) es += `pin p${i}: String = context.input.invoice, `;
  es += 'z: String }';
  // A temporal rule: the pins are counted into its leaf.
  const policies = 'permit (principal, action, resource) when temporal { formerly within 1h Ops::Action::"Pay"::request{ input.invoice: context.input.invoice } };';
  const start = process.cpuUsage();
  load(policies, { eventSchema: es });
  const used = process.cpuUsage(start), ms = (used.user + used.system) / 1000;
  assert.ok(ms < PROMPT_MS, `${PINS} pins took ${ms.toFixed(0)} ms`);
});

// ---------------------------------------------------------------- traces and values

const traceLine = (value: string) => `@1 scope(principal: Ops::Agent::"a", resource: Ops::Gateway::"g") request_context(input: { invoice: "i", amount: 1 }) Ops::Action::"Pay"::request(input: { invoice: "i", amount: 1 }, extra: ${value})`;

test(`a trace value nested ${DEEP} deep raises a DogwoodError`, () => {
  refused(() => parseTrace(traceLine(nest('[', '1', ']', DEEP))), /nest/, 'nested sets');
  refused(() => parseTrace(traceLine(nest('{ a: ', '1', ' }', DEEP))), /nest/, 'nested records');
  // Brackets that never close are no set: the text is the value, as the reference's reader has it. No recursion, no error.
  assert.equal(parseTrace(traceLine('['.repeat(DEEP)))[0]!.logged.get('extra'), '['.repeat(DEEP));
  refused(() => parseTrace(`@1 scope(principal: Ops::Agent::"a", resource: Ops::Gateway::"g") entities(Ops::Agent::"a": { level: ${nest('[', '1', ']', DEEP)} }) Ops::Action::"Pay"::request()`), /nest/, 'entity attribute');
  refused(() => parseTrace(`@1 request_context(input: ${nest('{ a: ', '1', ' }', DEEP)}) Ops::Action::"Pay"::request()`), /nest/, 'request context');
  // The reference allows a value 128 levels deep (log_parse::MAX_VALUE_DEPTH).
  assert.doesNotThrow(() => parseTrace(traceLine(nest('[', '1', ']', MAX_VALUE_DEPTH))), `${MAX_VALUE_DEPTH} levels`);
  refused(() => parseTrace(traceLine(nest('[', '1', ']', MAX_VALUE_DEPTH + 3))), /nest/, 'just over the limit');
});

test('an event built in code with a deeply nested value is refused, not recursed into', () => {
  const eventSchema = 'decision event <A>::request { ...inputs(A), extra: Ops::Numbers }';
  const e = load(cedar('true'), { eventSchema });
  const deep = (n: number): Value => { let v: Value = long(1n); for (let i = 0; i < n; i++) v = { k: 'set', items: [v] }; return v; };
  const record = (n: number): Value => { let v: Value = long(1n); for (let i = 0; i < n; i++) v = { k: 'record', fields: new Map([['a', v]]) }; return v; };
  const base = parseTraceLine(traceLine('[1]'));
  for (const [what, make] of [['logged', (ev: Event) => ev.logged.set('extra', deep(DEEP))], ['logged record', (ev: Event) => ev.logged.set('extra', record(DEEP))], ['context', (ev: Event) => ev.context.set('input', record(DEEP))]] as const) {
    const ev: Event = { ...base, logged: new Map(base.logged), context: new Map(base.context) };
    make(ev);
    const start = performance.now();
    const out = e.process(ev);
    assert.ok(performance.now() - start < PROMPT_MS, what);
    assert.equal(out.recorded, false, what);
    assert.equal(out.decision?.allowed, false, what);
    assert.match(out.reason ?? out.decision?.errors[0] ?? '', /nested deeper than the limit of 128/, what);
  }
  assert.equal(e.process(base).decision?.allowed, true, 'the engine still works afterwards');
});

// ---------------------------------------------------------------- like, and set equality

/** The textbook quadratic matcher, as the specification. */
function slowLike(pattern: string, literal: Set<number>, s: string): boolean {
  let reach = new Set([0]);
  for (let i = 0; i < pattern.length; i++) {
    const next = new Set<number>();
    if (pattern[i] === '*' && !literal.has(i)) { const from = Math.min(...reach); if (reach.size) for (let j = from; j <= s.length; j++) next.add(j); }
    else for (const j of reach) if (s[j] === pattern[i]) next.add(j + 1);
    reach = next;
  }
  return reach.has(s.length);
}

test('like agrees with the textbook matcher on every small pattern and input', () => {
  const alphabet = ['a', 'b', '*', '\\*'];
  let checked = 0;
  const patterns: { text: string; literal: number[] }[] = [];
  const build = (parts: string[]) => {
    let text = ''; const literal: number[] = [];
    for (const p of parts) { if (p === '\\*') literal.push(text.length); text += p === '\\*' ? '*' : p; }
    patterns.push({ text, literal });
  };
  const all = (prefix: string[], n: number) => { build(prefix); if (n > 0) for (const a of alphabet) all([...prefix, a], n - 1); };
  all([], 5);
  const inputs: string[] = [];
  const strings = (prefix: string, n: number) => { inputs.push(prefix); if (n > 0) for (const a of ['a', 'b', '*']) strings(prefix + a, n - 1); };
  strings('', 5);
  for (const p of patterns) {
    const m = likeMatcher(p.text, p.literal);
    const literal = new Set(p.literal);
    for (const s of inputs) {
      checked++;
      if (m(s) !== slowLike(p.text, literal, s)) assert.fail(`pattern ${JSON.stringify(p.text)} (literal stars at ${p.literal}) against ${JSON.stringify(s)}: got ${m(s)}`);
    }
  }
  assert.ok(checked > 400_000, `${checked} pairs`);
});

test('like is linear in pattern and input', () => {
  const n = 200_000;
  const cases: [string, string, boolean][] = [
    ['*a'.repeat(2000) + '*b', 'a'.repeat(n), false],
    ['*' + 'a'.repeat(1000) + 'b*', 'a'.repeat(n), false],
    ['*'.repeat(5000) + 'x', 'a'.repeat(n), false],
    ['a*'.repeat(5000), 'a'.repeat(n), true],
    ['*' + 'ab'.repeat(500) + 'c*', 'ab'.repeat(n / 2), false],
  ];
  for (const [pattern, input, want] of cases) {
    const start = performance.now();
    assert.equal(likeMatcher(pattern, [])(input), want, pattern.slice(0, 20));
    const ms = performance.now() - start;
    assert.ok(ms < 1000, `${pattern.slice(0, 20)}...: ${ms.toFixed(0)} ms`);
  }
  // Through the parser and evaluator too.
  const e = load(cedar(`principal.name like "${'*a'.repeat(500)}*b"`), { eventSchema: 'decision event <A>::request { ...inputs(A) }', onPolicyError: 'skip' });
  const ev = parseTraceLine(`@1 scope(principal: Ops::Agent::"a", resource: Ops::Gateway::"g") entities(Ops::Agent::"a": { level: 1, name: "${'a'.repeat(50_000)}", tags: [] }) request_context(input: { invoice: "i", amount: 1 }) Ops::Action::"Pay"::request(input: { invoice: "i", amount: 1 })`);
  const start = performance.now();
  assert.equal(e.process(ev).decision?.allowed, false);
  assert.ok(performance.now() - start < 1000);
});

test('set equality and containment do not go quadratic, and agree with pairwise comparison', () => {
  const n = 20_000;
  const a: Value = { k: 'set', items: Array.from({ length: n }, (_, i) => long(BigInt(i))) };
  const b: Value = { k: 'set', items: Array.from({ length: n }, (_, i) => long(BigInt(n - 1 - i))) };
  const c: Value = { k: 'set', items: [...(b as { items: Value[] }).items.slice(1), long(-1n)] };
  const start = performance.now();
  assert.equal(equals(a, b), true);
  assert.equal(equals(a, c), false);
  assert.ok(performance.now() - start < 1000, 'pairwise comparison of 20,000 members is 400 million steps');

  // valueKey is equality: every pair from a pool of awkward values.
  const e = (id: string): Value => ({ k: 'entity', type: 'T', id });
  const set = (...items: Value[]): Value => ({ k: 'set', items });
  const rec = (...f: [string, Value][]): Value => ({ k: 'record', fields: new Map(f) });
  const pool: Value[] = [true, false, '', 'a', 'T', 'l1', '"a"', 'a,b', long(1n), long(-1n), long(11n), e('a'), e(''), e('a"'), { k: 'entity', type: 'T"', id: 'a' },
    set(), set('a'), set('a', 'a'), set('a', 'b'), set('b', 'a'), set('a,b'), set(set()), set(set(), set()), set(long(1n), long(11n)), set(long(11n), long(1n)), set('l1'),
    rec(), rec(['a', 'b']), rec(['a', long(1n)]), rec(['a', 'b'], ['c', 'd']), rec(['c', 'd'], ['a', 'b']), rec(['a', set()]), rec(['a', rec()]), rec(['a,b', 'c']),
    { k: 'decimal', v: 1n }, { k: 'duration', v: 1n }, { k: 'datetime', v: 1n }, { k: 'ip', v: 1n, prefix: 32, bits: 32 }, { k: 'ip', v: 1n, prefix: 128, bits: 128 }, { k: 'ip', v: 1n, prefix: 24, bits: 32 }];
  for (const x of pool) for (const y of pool) assert.equal(valueKey(x) === valueKey(y), equals(x, y), `${valueKey(x)} vs ${valueKey(y)}`);
});
