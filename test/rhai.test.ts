/** The test harness's Rhai-subset interpreter: what it runs, and that it refuses what it does not model. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Dec, RhaiError, RhaiScript, RhaiUnsupported, type RhaiValue } from './rhai.ts';
import { corpusProviders } from './rhai-providers.ts';

const run = (source: string, args: RhaiValue[] = [], name = 'evaluate') => new RhaiScript(source).call(name, args);
const map = (o: Record<string, RhaiValue>) => new Map(Object.entries(o));

test('functions, blocks and values', () => {
  assert.equal(run('fn evaluate() { 1 + 2 * 3 }'), 7n);
  assert.equal(run('fn evaluate() { 1 + 2; }'), null, 'a block ending in `;` has no value');
  assert.equal(run('fn evaluate(x) { if x > 2 { "big" } else if x > 1 { "mid" } else { "small" } }', [2n]), 'mid');
  assert.equal(run('fn evaluate(x) { if x { return 1; } 2 }', [false]), 2n);
  assert.equal(run('fn evaluate(x) { if x { 1 } }', [false]), null);
  assert.equal(run('fn evaluate(x) { let y = if x { 1 } else { 2 }; y }', [true]), 1n);
  assert.equal(run('// a comment\nfn evaluate(x) { helper(x) + helper(1) } // trailing\nfn helper(n) { n * -2 }', [5n]), -12n);
  assert.equal(run('fn evaluate() { let s = "a\\"b"; s.len() }'), 3n);
  assert.equal(run('fn evaluate() { "日本 語".len() }'), 4n, 'a string is measured in characters');
  assert.deepEqual(run('fn evaluate() { #{ b: 1, "a-b": [true, ()], c: #{} } }'), map({ b: 1n, 'a-b': [true, null], c: new Map() }));
  assert.equal(run('fn evaluate(x) { type_of(x) }', [null]), '()');
  assert.deepEqual(['x', 1n, true, new Dec(5n, 1), [], new Map()].map((v) => run('fn evaluate(x) { type_of(x) }', [v])), ['string', 'i64', 'bool', 'decimal', 'array', 'map']);
});

test('variables, loops and containers', () => {
  assert.equal(run('fn evaluate(xs) { let n = 0; for x in xs { if x.len() > 1 { n += 1; } } n }', [['a', 'bc', 'def']]), 2n);
  assert.deepEqual(run('fn evaluate() { let out = []; out.push(1); out.push("x"); out }'), [1n, 'x']);
  assert.deepEqual(run('fn evaluate() { let m = #{}; m["k"] = 1; m.j = 2; m.k += 5; m }'), map({ k: 6n, j: 2n }));
  assert.deepEqual(run('fn evaluate(m) { m.keys() }', [map({ b: 1n, a: 2n })]), ['a', 'b']);
  assert.deepEqual(run('fn evaluate(m) { m.values() }', [map({ b: 1n, a: 2n })]), [2n, 1n]);
  assert.equal(run('fn evaluate(m) { m.missing }', [map({})]), null, 'a missing map property is unit');
  assert.equal(run('fn evaluate(m) { m["a"].n }', [map({ a: map({ n: 3n }) })]), 3n);
  assert.deepEqual(['a', ['x', 'a'], map({ a: 1n })].map((v) => run('fn evaluate(v) { v.contains("a") }', [v])), [true, true, true]);
  // A function gets copies: changing a parameter does not change the caller's value.
  assert.deepEqual(run('fn evaluate() { let a = [1]; grow(a); a }\nfn grow(xs) { xs.push(2); xs }'), [1n]);
  // A block's variables end with the block.
  assert.throws(() => run('fn evaluate() { if true { let y = 1; } y }'), RhaiError);
});

test('comparison, decimals and short-circuiting', () => {
  assert.equal(run('fn evaluate(a, b) { a == b }', [1n, '1']), false, 'different types are unequal, not an error');
  assert.equal(run('fn evaluate(a) { a == () }', [null]), true);
  assert.equal(run('fn evaluate() { parse_decimal("0.50") == parse_decimal("0.5") }'), true);
  assert.equal(run('fn evaluate(d) { d >= parse_decimal("0.5") && d < parse_decimal("0.75") }', [new Dec(7n, 1)]), true);
  assert.deepEqual(run('fn evaluate(d) { d + d }', [new Dec(45n, 2)]), new Dec(90n, 2));
  assert.equal(run('fn evaluate() { "abc" < "abd" }'), true);
  assert.equal(run('fn evaluate(x) { x == () || x.len() > 3 }', [null]), true, '`||` does not evaluate its right side');
  assert.equal(run('fn evaluate(x) { x != () && x.len() > 3 }', [null]), false);
  assert.equal(run('fn evaluate() { to_lower("MiXed") }'), 'mixed');
});

test('the regex host functions, as the reference registers them', () => {
  const re = (f: string, pattern: string, text: string) => run(`fn evaluate(p, t) { ${f}(p, t) }`, [pattern, text]);
  assert.equal(re('regex_is_match', '^[A-Z]+$', 'ABC'), true);
  assert.equal(re('regex_is_match', '^[A-Z]+$', 'ABc'), false);
  assert.equal(re('regex_is_match', '(?i)insider', 'An INSIDER tip'), true);
  assert.equal(re('regex_find', '[0-9]{3}-[0-9]{2}-[0-9]{4}', 'ssn 123-45-6789.'), '123-45-6789');
  assert.equal(re('regex_find', '[0-9]+', 'none'), '');
  assert.equal(re('regex_count', '[0-9]', 'a1b22c'), 3n);
  assert.equal(re('regex_count', '[A-Za-z0-9._]+@[A-Za-z0-9.]+[.][A-Za-z]+', 'a@b.co, c.d@e.org'), 2n);
  assert.equal(re('regex_count', 'a*', 'baaac'), 3n, 'empty matches count as in Rust: not one directly after a match');
  // `$` is the end of the text only, and `.` does not match a newline, in both engines.
  assert.equal(re('regex_is_match', '^a.c$', 'a\nc'), false);
  // Syntax whose meaning differs between Rust's `regex` and JavaScript, or that could be slow, is refused.
  for (const pattern of ['\\d+', '\\w', '\\bword\\b', '(?m)^a', '(?P<n>a)', 'a(?=b)', '(a)\\1', '[[:alpha:]]', '[a&&b]', '(a+)+', '\\p{L}', 'a{2,1}', '(', 'a**']) {
    assert.throws(() => re('regex_is_match', pattern, 'text'), RhaiUnsupported, pattern);
  }
});

test('anything outside the subset is refused, not guessed at', () => {
  const refused = [
    'let x = 1;', // a statement outside a function
    'fn evaluate() { while true { } }',
    'fn evaluate() { loop { break; } }',
    'fn evaluate() { switch 1 { 1 => 2 } }',
    'fn evaluate() { throw "x"; }',
    'fn evaluate() { try { 1 } catch { 2 } }',
    'fn evaluate() { 1.5 }',
    'fn evaluate() { 1 / 2 }',
    'fn evaluate() { 7 % 2 }',
    'fn evaluate() { `template` }',
    "fn evaluate() { 'c' }",
    'fn evaluate() { "a\\x41" }',
    'fn evaluate() { |x| x }',
    'fn evaluate() { 1..3 }',
    'fn evaluate() { const X = 1; X }',
    'fn evaluate() { import "m" as m; 1 }',
    'fn evaluate() { this }',
    'fn evaluate(x) { x in [1] }',
    'fn evaluate(x, x) { x }',
    'fn evaluate() { 1 }\nfn evaluate() { 2 }',
    '/* block */ fn evaluate() { 1 }',
    'fn evaluate() { #{ a: 1, a: 2 } }',
  ];
  for (const source of refused) assert.throws(() => new RhaiScript(source), RhaiUnsupported, source);
  const refusedWhenRun: [string, RhaiValue[]][] = [
    ['fn evaluate(x) { x.trim() }', ['a']], // a Rhai function this interpreter does not have
    ['fn evaluate(x) { print(x) }', ['a']],
    ['fn evaluate(x) { eval(x) }', ['1']],
    ['fn evaluate(x) { http_get(x) }', ['http://localhost/']],
    ['fn evaluate(x) { x + 1 }', ['a']], // mixed-type `+`, which Rhai defines in its own way
    ['fn evaluate(x) { x * x }', [new Dec(5n, 1)]],
    ['fn evaluate(x) { to_lower(x) }', ['İ']],
    ['fn evaluate(x) { x[0] }', ['abc']],
    ['fn evaluate(x) { for c in x { } }', ['abc']],
    ['fn evaluate(x) { x.helper() }\nfn helper(v) { v }', [1n]],
    ['fn evaluate(x) { parse_decimal(x) }', ['1e3']],
  ];
  for (const [source, args] of refusedWhenRun) assert.throws(() => run(source, args), RhaiUnsupported, source);
});

test('a script that would come near the reference sandbox limits is refused, since the two do not count alike', () => {
  assert.throws(() => run('fn evaluate(xs) { let n = 0; for a in xs { for b in xs { for c in xs { n += 1; } } } n }', [new Array(60).fill(1n)]), /too close to the reference's sandbox limit/);
  assert.throws(() => run('fn evaluate(n) { evaluate(n + 1) }', [0n]), RhaiUnsupported);
  assert.throws(() => run('fn evaluate(s) { for i in [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] { s += s; } s }', ['x']), RhaiUnsupported);
});

test('a script error is an error of the script, as under the reference', () => {
  assert.throws(() => run('fn evaluate() { let a = []; a[3] }'), RhaiError);
  assert.throws(() => run('fn evaluate() { missing }'), RhaiError);
  assert.throws(() => run('fn evaluate(x) { x.len() }', [null]), RhaiError);
  assert.throws(() => run('fn evaluate(x) { x.prop }', ['a']), RhaiError);
  assert.throws(() => run('fn evaluate() { 9223372036854775807 + 1 }'), RhaiError);
  assert.throws(() => run('fn evaluate() { parse_decimal("abc") }'), RhaiError);
  assert.throws(() => new RhaiScript('fn other() { 1 }').call('evaluate', []), RhaiError);
});

test('the adapter carries values across the provider interface, and reports what it cannot carry', async () => {
  const declared = (script: string) => JSON.stringify({ availableProviders: { 'P::F': { argumentTypes: [], outputType: { paramType: 'string' }, availableMethods: { m: { argumentTypes: [], outputType: { paramType: 'string' } } }, implementation: { kind: 'rhai', script } } } });
  const info = { provider: 'P::F', signal: new AbortController().signal, timeoutMs: 1000 };
  const ok = corpusProviders('/nonexistent', declared('fn evaluate(d, xs, r) { #{ d: d + d, n: xs.len(), r: r.k, u: () } }\nfn m(input) { input.d }'));
  const out = await ok.implementations['P::F']!.evaluate([{ k: 'decimal', v: 2500n }, ['a', 'b'], { k: 'v' }], info);
  assert.deepEqual({ ...(out as object) }, { d: { k: 'decimal', v: 5000n }, n: 2n, r: 'v', u: null });
  assert.deepEqual(await ok.implementations['P::F']!.methods!['m']!({ d: 'x' }, [], { ...info, method: 'm' }), 'x');
  assert.deepEqual(ok.unsupported, []);

  // A decimal Cedar cannot read has no counterpart here: the case is reported, never quietly passed.
  const wide = corpusProviders('/nonexistent', declared('fn evaluate() { parse_decimal("1.23456") }'));
  assert.throws(() => wide.implementations['P::F']!.evaluate([], info), RhaiUnsupported);
  assert.equal(wide.unsupported.length, 1);
  const outside = corpusProviders('/nonexistent', declared('fn evaluate() { while true { } }'));
  assert.match(outside.unsupported[0]!, /^P::F: outside the supported Rhai subset/);
  // A script file is read from the case's own directory only.
  const escaping = corpusProviders('/nonexistent', JSON.stringify({ availableProviders: { 'P::F': { implementation: { kind: 'rhai', scriptFile: '../other/x.rhai' } } } }));
  assert.match(escaping.unsupported[0]!, /outside the case directory/);
  // Stubs never run: they only make a must-reject case complete enough to load.
  const stubs = corpusProviders('/nonexistent', declared('fn evaluate() { 1 }'), true);
  assert.throws(() => stubs.implementations['P::F']!.evaluate([], info), /a stub/);
  assert.deepEqual(Object.keys(stubs.implementations['P::F']!.methods!), ['m']);
});
