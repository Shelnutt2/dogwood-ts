/**
 * The trace reader's cost is linear in the length of what it is given
 * (security review, G-26: one trim was quadratic in a run of white space,
 * and a 78 kB line held the process for half a minute).
 *
 * Every hostile family (a run of one kind of character) is put at every
 * position of a line, and the reviewer's own shapes are kept as they were.
 * Each case is read at n and at 4n characters, and the processor time of
 * the two is compared: a linear reader takes four times as long, a quadratic
 * one sixteen. Processor time, not wall-clock time, and the best of a few
 * runs, so that a busy machine does not decide the result.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DogwoodError, parseTrace, parseTraceLine } from '../src/index.ts';
import { MAX_TRACE_LINE_LENGTH } from '../src/trace.ts';

/** Processor time of `f`, in milliseconds: the best of `runs`. */
function cpu(f: () => void, runs: number): number {
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const before = process.cpuUsage();
    try { f(); } catch (e) { if (!(e instanceof DogwoodError)) throw e; /* a refusal is fine: the time is the question */ }
    const used = process.cpuUsage(before);
    best = Math.min(best, (used.user + used.system) / 1000);
  }
  return best;
}

/** A linear reader meets each of these with room to spare; a quadratic one meets none. */
const FIRST = 10_000;           // characters in the first, small reading
const FIRST_MS = 250;           // ... which may take this long: 25 microseconds a character
const RATIO = 10;              // time at 4n over time at n: 4 when linear (up to 6 where the garbage collector changes regime), 16 when quadratic
const FLOOR_MS = 2;             // a reading faster than this is compared as if it took this long
// The ratio is what shows a reader is linear. This only catches one that is linear and far too slow: the slowest shape takes
// 0.7 to 1.0 here on Node 22, 24 and 26, the same from 0.24 to 7.7 million characters, and took 2.3 on a slow CI runner.
const MICROSECONDS_A_CHARACTER = 6;

interface Measured { name: string; small: number; n: number; atN: number; at4N: number; ratio: number }
function measure(name: string, make: (n: number) => string, n: number): Measured {
  // The small reading first: if the reader is quadratic here, this fails in a second instead of running for hours.
  const small = cpu(() => parseTrace(make(FIRST)), 1);
  assert.ok(small < FIRST_MS, `${name}: ${FIRST} characters took ${small.toFixed(0)} ms of processor time`);
  const a = make(n), b = make(4 * n);
  let atN = cpu(() => parseTrace(a), 3), at4N = cpu(() => parseTrace(b), 3);
  // A ratio over the bound is measured again before it is believed: a busy machine does not survive the best of ten
  // readings, and a quadratic reader does. (Measured on Node 22.19, 24.24 and 26.15: at most 6.8.)
  if (at4N / Math.max(atN, FLOOR_MS) >= RATIO) {
    atN = Math.min(atN, cpu(() => parseTrace(a), 7));
    at4N = Math.min(at4N, cpu(() => parseTrace(b), 7));
  }
  const ratio = at4N / Math.max(atN, FLOOR_MS);
  assert.ok(ratio < RATIO, `${name}: ${a.length} characters took ${atN.toFixed(1)} ms and ${b.length} took ${at4N.toFixed(1)} ms: a ratio of ${ratio.toFixed(1)}, which is not linear`);
  assert.ok(at4N < (b.length * MICROSECONDS_A_CHARACTER) / 1000, `${name}: ${b.length} characters took ${at4N.toFixed(0)} ms, more than ${MICROSECONDS_A_CHARACTER} microseconds a character`);
  return { name, small, n: a.length, atN, at4N, ratio };
}

// One valid line, cut at the places a run can be put.
const POSITIONS: [string, (run: string) => string][] = [
  ['before @', (r) => `${r}@5 scope(principal: App::User::"m", resource: App::Doc::"d") request_context(input: { doc: "a" }) App::Action::"Read"::request(input: { doc: "a" }, callerPrincipal: App::User::"m", requestId: "r")`],
  ['inside the timestamp', (r) => `@5${r}5 scope(principal: App::User::"m", resource: App::Doc::"d") request_context(input: { doc: "a" }) App::Action::"Read"::request(input: { doc: "a" }, callerPrincipal: App::User::"m", requestId: "r")`],
  ['after the timestamp', (r) => `@5 ${r}scope(principal: App::User::"m", resource: App::Doc::"d") request_context(input: { doc: "a" }) App::Action::"Read"::request(input: { doc: "a" }, callerPrincipal: App::User::"m", requestId: "r")`],
  ['inside scope', (r) => `@5 scope(principal: ${r}App::User::"m", resource: App::Doc::"d") request_context(input: { doc: "a" }) App::Action::"Read"::request(input: { doc: "a" }, callerPrincipal: App::User::"m", requestId: "r")`],
  ['inside an entity id', (r) => `@5 scope(principal: App::User::"m${r}", resource: App::Doc::"d") request_context(input: { doc: "a" }) App::Action::"Read"::request(input: { doc: "a" }, callerPrincipal: App::User::"m${r}", requestId: "r")`],
  ['inside entities', (r) => `@5 scope(principal: App::User::"m", resource: App::Doc::"d") entities(App::User::"m": { level: 1 ${r}} in [App::Group::"g"${r}]) request_context(input: { doc: "a" }) App::Action::"Read"::request(input: { doc: "a" }, callerPrincipal: App::User::"m", requestId: "r")`],
  ['between groups', (r) => `@5 scope(principal: App::User::"m", resource: App::Doc::"d")${r} request_context(input: { doc: "a" })${r} App::Action::"Read"::request(input: { doc: "a" }, callerPrincipal: App::User::"m", requestId: "r")`],
  ['inside a string', (r) => `@5 scope(principal: App::User::"m", resource: App::Doc::"d") request_context(input: { doc: "a${r}b" }) App::Action::"Read"::request(input: { doc: "a${r}b" }, callerPrincipal: App::User::"m", requestId: "r")`],
  ['inside a record', (r) => `@5 scope(principal: App::User::"m", resource: App::Doc::"d") request_context(input: { doc: ${r}"a" }) App::Action::"Read"::request(input: { ${r}doc: "a"${r} }, callerPrincipal: App::User::"m", requestId: "r")`],
  ['inside a set', (r) => `@5 scope(principal: App::User::"m", resource: App::Doc::"d") request_context(input: { tags: [1, ${r}2] }) App::Action::"Read"::request(input: { tags: [1,${r} 2] }, callerPrincipal: App::User::"m", requestId: "r")`],
  ['inside the event head', (r) => `@5 scope(principal: App::User::"m", resource: App::Doc::"d") request_context(input: { doc: "a" }) App::Action${r}::"Read"${r}::request(input: { doc: "a" }, callerPrincipal: App::User::"m", requestId: "r")`],
  ['between fields', (r) => `@5 scope(principal: App::User::"m", resource: App::Doc::"d") request_context(input: { doc: "a" }) App::Action::"Read"::request(input: { doc: "a" },${r} callerPrincipal: App::User::"m",${r} requestId: "r")`],
  ['in a field name', (r) => `@5 scope(principal: App::User::"m", resource: App::Doc::"d") request_context(input: { doc: "a" }) App::Action::"Read"::request(input: { doc: "a" }, caller${r}Principal: App::User::"m", requestId: "r")`],
  ['at the end of the line', (r) => `@5 scope(principal: App::User::"m", resource: App::Doc::"d") request_context(input: { doc: "a" }) App::Action::"Read"::request(input: { doc: "a" }, callerPrincipal: App::User::"m", requestId: "r")${r}`],
];
const repeat = (unit: string) => (n: number) => unit.repeat(Math.ceil(n / unit.length));
// A run of each kind of character the reader treats specially, and of the ones it does not.
const FAMILIES: [string, (n: number) => string][] = [
  ['spaces', repeat(' ')],
  ['tabs', repeat('\t')],
  ['carriage returns', repeat('\r')],
  ['no-break spaces', repeat('\u00a0')],
  ['unicode white space', repeat('\u2003\u3000\u0085\u2028\u1680\u205f')],
  ['space and a letter', repeat(' a')],
  ['quotes', repeat('"')],
  ['escaped quotes', repeat('\\"')],
  ['apostrophes', repeat('\'')],
  ['backslashes', repeat('\\')],
  ['backslash and a letter', repeat('\\q')],
  ['unicode escapes', repeat('\\u{41}')],
  ['unclosed unicode escapes', repeat('\\u{')],
  ['hex escapes', repeat('\\x4')],
  ['open brackets', repeat('[')],
  ['close brackets', repeat(']')],
  ['bracket pairs', repeat('[]')],
  ['open braces', repeat('{')],
  ['close braces', repeat('}')],
  ['open parentheses', repeat('(')],
  ['close parentheses', repeat(')')],
  ['mixed brackets', repeat('([{)]}')],
  ['commas', repeat(',')],
  ['colons', repeat(':')],
  ['double colons and a quote', repeat('::"')],
  ['path segments', repeat('A::')],
  ['digits', repeat('9')],
  ['zeros', repeat('0')],
  ['digits and dots', repeat('9.')],
  ['signs', repeat('-')],
  ['at signs', repeat('@')],
  ['letters', repeat('a')],
  ['underscores', repeat('_')],
  ['non-Latin letters', repeat('\u4e2d')],
  ['surrogate pairs', repeat('\u{1F600}')],
  ['the word in', repeat(' in ')],
  ['null bytes', repeat('\0')],
];

test('G-26: a run of any character, anywhere in a line, is read in linear time', () => {
  const n = 100_000;
  let worst: Measured | undefined, slowest: Measured | undefined;
  let cases = 0;
  for (const [family, run] of FAMILIES) {
    for (const [position, line] of POSITIONS) {
      const m = measure(`a run of ${family} ${position}`, (k) => line(run(k)), n);
      cases++;
      if (!worst || m.ratio > worst.ratio) worst = m;
      if (!slowest || m.at4N / m.n > slowest.at4N / slowest.n) slowest = m;
    }
  }
  assert.equal(cases, FAMILIES.length * POSITIONS.length);
  console.log(`    ${cases} cases (${FAMILIES.length} runs at ${POSITIONS.length} positions), each at about ${n} and ${4 * n} characters; the largest ratio is ${worst!.ratio.toFixed(1)} (${worst!.name}); the slowest is ${slowest!.name}: ${slowest!.at4N.toFixed(0)} ms of processor time for ${4 * slowest!.n} characters`);
});

test('G-26: the reviewer\'s shapes, the ones that were linear and the ones that were not', () => {
  const head = '@5 scope(principal: App::User::"m", resource: App::Doc::"d") request_context(input: { }) App::Action::"Read"::request(input: { a: ';
  const tail = ' }, callerPrincipal: App::User::"m", callerResource: App::Doc::"d", requestId: "r")';
  const shapes: [string, (n: number) => string][] = [
    // r2/31-trace-perf.ts: 25 shapes that were linear before the fix, and must stay so.
    ['open brackets, never closed', (n) => head + '['.repeat(n)],
    ['brackets opened and closed', (n) => head + '['.repeat(n) + ']'.repeat(n) + tail],
    ['a string of backslashes', (n) => `${head}"${'\\\\'.repeat(n / 2)}"${tail}`],
    ['a string never closed', (n) => `${head}"${'a'.repeat(n)}`],
    ['unicode escapes', (n) => `${head}"${'\\u{41}'.repeat(n / 6)}"${tail}`],
    ['commas', (n) => `${head}[${','.repeat(n)}]${tail}`],
    ['minus signs', (n) => `${head}${'-'.repeat(n)}1${tail}`],
    ['dots', (n) => `${head}1${'.'.repeat(n)}${tail}`],
    ['digits', (n) => head + '9'.repeat(n) + tail],
    ['digits then a dot and digits', (n) => `${head}${'9'.repeat(n / 2)}.${'9'.repeat(n / 2)}${tail}`],
    ['path segments A::A::...', (n) => `${head}${'A::'.repeat(n / 3)}"x"${tail}`],
    ['nested records {a:{a:', (n) => head + '{a:'.repeat(n / 3)],
    ['ip("....")', (n) => `${head}ip("${'1.'.repeat(n / 2)}")${tail}`],
    ['ip with colons', (n) => `${head}ip("${':'.repeat(n)}")${tail}`],
    ['duration digits', (n) => `${head}duration("${'1'.repeat(n)}")${tail}`],
    ['datetime junk', (n) => `${head}datetime("${'2'.repeat(n)}")${tail}`],
    ['decimal("1.000...")', (n) => `${head}decimal("1.${'0'.repeat(n)}")${tail}`],
    ['many lines of @', (n) => '@\n'.repeat(n / 2)],
    ['many blank lines', (n) => '\n'.repeat(n)],
    ['comment lines', (n) => `# ${'x'.repeat(50)}\n`.repeat(n / 53)],
    ['set of small values', (n) => `${head}[${'1,'.repeat(n / 2)}1]${tail}`],
    ['scope of many fields', (n) => `@5 scope(${'a: 1, '.repeat(n / 6)}`],
    ['identifier run', (n) => head + 'a'.repeat(n) + tail],
    ['quote storm', (n) => head + '"'.repeat(n) + tail],
    ['close parens', (n) => head + ')'.repeat(n)],
    // r2/32-trace-spaces.ts and r2/33-trace-spaces-ref.ts: the four that were quadratic.
    ['white space inside a value', (n) => `${head}"a${' '.repeat(n)}b"${tail}`],
    ['white space after the timestamp', (n) => `@5${' '.repeat(n)}${head.slice(2)}1${tail}`],
    ['white space between fields', (n) => `${head}1 },${' '.repeat(n)}callerPrincipal: App::User::"m", requestId: "r")`],
    ['a document name with spaces in it', (n) => `@5 scope(principal: App::User::"m", resource: App::Doc::"a${' '.repeat(n)}b") App::Action::"Read"::request(callerPrincipal: App::User::"m", callerResource: App::Doc::"a${' '.repeat(n)}b", requestId: "r")`],
    // Many short lines, each with a run in it.
    ['many lines, a run in each', (n) => `@5 scope(principal: App::User::"m${' '.repeat(500)}") App::Action::"Read"::request(requestId: "r")\n`.repeat(Math.ceil(n / 560))],
    // The deepest nesting the reader takes, around a long value: every level reads the value again.
    ['128 levels of brackets around a long string', (n) => `${head}${'['.repeat(120)}"${'a'.repeat(n / 8)}"${']'.repeat(120)}${tail}`],
    ['sets of sets of numbers', (n) => `${head}${'['.repeat(100)}${'1,'.repeat(n / 16)}1${']'.repeat(100)}${tail}`],
  ];
  const results = shapes.map(([name, make]) => measure(name, make, 240_000));
  const worst = results.reduce((a, b) => (b.ratio > a.ratio ? b : a));
  console.log(`    ${results.length} shapes at 240,000 and 960,000 characters; the largest ratio is ${worst.ratio.toFixed(1)} (${worst.name})`);
});

test('G-26: a megabyte of white space inside one valid event is read at once, and the event is the same', () => {
  const run = ' '.repeat(1024 * 1024);
  const line = (r: string) => `@5 scope(principal: App::User::"m", resource: App::Doc::"a${r}b")${r} request_context(input: {${r} doc: "a${r}b" })${r}App::Action::"Read"::request(input: { doc:${r}"a${r}b"${r}},${r}callerPrincipal: App::User::"m", callerResource: App::Doc::"a${r}b", requestId: "r")`;
  let events: ReturnType<typeof parseTrace> = [];
  const ms = cpu(() => { events = parseTrace(line(run)); }, 1);
  // One reading, so the bound is wide: 220 to 320 ms measured on Node 22.19, 24.24 and 26.15; the quadratic reader took seconds for 20,000 spaces.
  assert.ok(ms < 5000, `${ms.toFixed(0)} ms of processor time for a ${(line(run).length / 1048576).toFixed(0)} MiB line`);
  assert.equal(events.length, 1);
  const ev = events[0]!;
  assert.deepEqual(ev.resource, { type: 'App::Doc', id: `a${run}b` });
  assert.equal((ev.logged.get('input') as { fields: Map<string, unknown> }).fields.get('doc'), `a${run}b`);
  // White space outside strings is not part of anything: the same event as the line without it, but for the strings.
  const plain = parseTraceLine(line(''));
  assert.deepEqual([ev.ts, ev.ns, ev.action, ev.kind, [...ev.logged.keys()], [...ev.context.keys()]], [plain.ts, plain.ns, plain.action, plain.kind, [...plain.logged.keys()], [...plain.context.keys()]]);
  console.log(`    ${ms.toFixed(0)} ms of processor time for a ${(line(run).length / 1048576).toFixed(0)} MiB line`);
});

test('G-26: the longest line the reader takes is stated, and a longer one is refused before it is read', () => {
  assert.equal(MAX_TRACE_LINE_LENGTH, 16 * 1024 * 1024);
  const long = `@5 App::Action::"Read"::request(requestId: "${'x'.repeat(MAX_TRACE_LINE_LENGTH)}")`;
  const ms = cpu(() => assert.throws(() => parseTraceLine(long), /a trace line longer than the limit of 16777216 characters/), 1);
  assert.ok(ms < 250, `${ms.toFixed(0)} ms to refuse it`);
  assert.throws(() => parseTrace(`@1 App::Action::"Read"::request(requestId: "r")\n${long}`), (e: unknown) => e instanceof DogwoodError && /^line 2: a trace line longer than the limit/.test(e.message));
  // Every Unicode white-space character is trimmed, and nothing else is: U+FEFF and U+200B are not white space to the reference.
  const ws = '\t\n\v\f\r \u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000';
  assert.equal(parseTraceLine(`${ws}@5${ws}App::Action::"Read"::request(${ws}requestId${ws}:${ws}"r"${ws})${ws}`).logged.get('requestId'), 'r');
  for (const notSpace of ['\ufeff', '\u200b', '\u180e', '\u0000']) {
    assert.equal(parseTraceLine(`@5 App::Action::"Read"::request(requestId: ${notSpace}r${notSpace})`).logged.get('requestId'), `${notSpace}r${notSpace}`);
  }
});
