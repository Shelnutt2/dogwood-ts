/**
 * Input generation: take a seed (or a repeated-construct family instance) and
 * apply a few byte-level and grammar-aware mutations. `makeInput` is a pure
 * function of (seed, target, iteration), so any input can be regenerated from
 * its iteration number alone: that is how a hang is attributed.
 */
import { expand, familiesFor } from './families.ts';
import { hash32, makeRng, type Rng } from './prng.ts';
import type { Pool, Target } from './seeds.ts';

export interface GenConfig {
  /** Upper bound on every generated nesting depth and repetition count. */
  maxNesting: number;
  /** Inputs are truncated to this many characters. */
  maxLength: number;
}
export const DEFAULT_CONFIG: GenConfig = { maxNesting: 100_000, maxLength: 100_000 };

// ---------------------------------------------------------------- a tolerant, lossless tokenizer

type Tok = { k: 'ws' | 'comment' | 'str' | 'id' | 'num' | 'punct'; s: string };
const PUNCT3 = ['...'];
const PUNCT2 = ['::', '==', '!=', '<=', '>=', '&&', '||'];
const isIdStart = (c: string) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_';
const isDigit = (c: string) => c >= '0' && c <= '9';
const isWs = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r';

/** Never throws; concatenating the tokens gives back the input. */
export function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    let j = i + 1;
    let k: Tok['k'] = 'punct';
    if (isWs(c)) { while (j < src.length && isWs(src[j]!)) j++; k = 'ws'; }
    else if (c === '/' && src[j] === '/') { while (j < src.length && src[j] !== '\n') j++; k = 'comment'; }
    else if (c === '"') {
      while (j < src.length && src[j] !== '"' && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      j = Math.min(j + 1, src.length);
      k = 'str';
    } else if (isIdStart(c)) { while (j < src.length && (isIdStart(src[j]!) || isDigit(src[j]!))) j++; k = 'id'; }
    else if (isDigit(c)) { while (j < src.length && isDigit(src[j]!)) j++; k = 'num'; }
    else if (PUNCT3.some((p) => src.startsWith(p, i))) j = i + 3;
    else if (PUNCT2.some((p) => src.startsWith(p, i))) j = i + 2;
    out.push({ k, s: src.slice(i, j) });
    i = j;
  }
  return out;
}
const join = (toks: Tok[]) => toks.map((t) => t.s).join('');

const OPEN: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
/**
 * A token span that is bracket-balanced: from a random token to its matching
 * closer if it opens a bracket, otherwise a short run that stays at one level.
 */
function balancedSpan(rng: Rng, toks: Tok[]): [number, number] | null {
  const solid = toks.map((t, i) => (t.k === 'ws' || t.k === 'comment' ? -1 : i)).filter((i) => i >= 0);
  if (!solid.length) return null;
  const start = rng.pick(solid);
  const first = toks[start]!;
  let depth = 0;
  if (first.k === 'punct' && OPEN[first.s]) {
    for (let j = start; j < toks.length; j++) {
      const t = toks[j]!;
      if (t.k !== 'punct') continue;
      if (OPEN[t.s]) depth++;
      else if (t.s === ')' || t.s === ']' || t.s === '}') { depth--; if (depth === 0) return [start, j]; }
    }
    return [start, start];
  }
  const want = 1 + rng.int(8);
  let end = start, taken = 0;
  for (let j = start; j < toks.length && taken < want; j++) {
    const t = toks[j]!;
    if (t.k === 'ws' || t.k === 'comment') continue;
    if (t.k === 'punct') {
      if (OPEN[t.s]) depth++;
      else if (t.s === ')' || t.s === ']' || t.s === '}') { if (depth === 0) break; depth--; }
      else if (depth === 0 && (t.s === ';' || t.s === ',')) break;
    }
    if (depth === 0) end = j;
    taken++;
  }
  return [start, end];
}

/**
 * A coarse description of what an input repeats: its most frequent pair of
 * adjacent tokens. A hang has no stack trace to group by, so hangs caused by
 * the same repeated construct are collapsed under this instead.
 */
export function shapeKey(src: string): string {
  const solid = tokenize(src.slice(0, 20_000)).filter((t) => t.k !== 'ws' && t.k !== 'comment');
  const counts = new Map<string, number>();
  let best = '', bestCount = 0;
  for (let i = 0; i + 1 < solid.length; i++) {
    const a = solid[i]!, b = solid[i + 1]!;
    const pair = `${a.k === 'str' ? '"…"' : a.k === 'num' ? '0' : a.s} ${b.k === 'str' ? '"…"' : b.k === 'num' ? '0' : b.s}`;
    const n = (counts.get(pair) ?? 0) + 1;
    counts.set(pair, n);
    if (n > bestCount || (n === bestCount && pair < best)) { best = pair; bestCount = n; }
  }
  return bestCount >= 4 ? `repeats "${best}"` : 'no repeated construct';
}

// ---------------------------------------------------------------- dictionaries

const HOSTILE_NAMES = ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', 'prototype', 'length'];
const COMMON = ['(', ')', '[', ']', '{', '}', ',', ';', ':', '::', '.', '==', '!=', '<', '<=', '>', '>=', '&&', '||', '!', '+', '-', '*', '/', '%', '=', '?', '$', '@',
  'true', 'false', 'null', '0', '1', '-1', '9223372036854775807', '9223372036854775808', '-9223372036854775808', '""', '"a"', ...HOSTILE_NAMES];
const DICT: Record<Target, string[]> = {
  policy: [...COMMON, 'permit', 'forbid', 'when', 'unless', 'principal', 'action', 'resource', 'context', 'if', 'then', 'else', 'in', 'has', 'like', 'is',
    'temporal', 'formerly', 'previous', 'since', 'within', 'exists', 'count', 'sum', 'for', 'where', 'tp', 'def', 'cedar', 'guardrails', '_',
    'decimal("1.5")', 'ip("10.0.0.1/8")', 'datetime("2024-01-01")', 'duration("1h")', 'decimal', 'ip', 'datetime', 'duration',
    'Timepoint', 'Long', 'String', 'Bool', 'Fz::User', 'Fz::User::"u1"', 'Fz::Action::"Read"', 'Fz::Action::"Login"::request{}', 'Fz::Action::"Login"::response{ input.doc: _ }',
    '.contains(1)', '.containsAll([])', '.containsAny([])', '.isEmpty()', '.hasTag("k")', '.getTag("k")', '.lessThan(decimal("1.0"))', '.isInRange(ip("::/0"))', '.offset(duration("1s"))', '.toDate()',
    'context.input.doc', 'context.input.n', 'principal.level', 'resource.owner', '?x', '?w', '$t', 'x', 'n', 't', '@id("x")', '1h', '0s', '1d', '30m', '99999999999999999999d', '-1h',
    'count_within(1h, ', 'sum_within(', 'bind(n, ', 'count_distinct_within(', '"a*b"', '"\\*"', '"\\u{0}"', '"\\u{D800}"', '"\\u{110000}"', '"\\x7f"', '"\\x80"', '"\\0"', 'within 1h', 'input.doc: x', 'callerPrincipal: principal'],
  schema: [...COMMON, 'namespace', 'entity', 'action', 'type', 'in', 'appliesTo', 'principal', 'resource', 'context', 'Set', 'Set<', 'enum', 'tags', 'Long', 'String', 'Bool',
    'decimal', 'datetime', 'duration', 'ipaddr', '__cedar', '__cedar::Long', '?:', 'input', 'output', 'Action', 'Action::"a"', '@doc("x")', 'T', 'E', 'a: Long', 'b?: String', '{ }'],
  'event-schema': [...COMMON, 'decision', 'event', 'pin', 'inputs', 'outputs', 'principalType', 'resourceType', 'principalType(A)', 'resourceType(A)', 'max_window', 'max_horizon', '...', '...inputs(A)', '...outputs(A)',
    '<A>', 'A', 'context', 'principal', 'resource', '= principal', '= resource', '= context.input.doc', 'request', 'response', 'error', 'String', 'Long', 'Bool', 'Set<String>', 'Fz::User',
    's', 'm', 'h', 'd', '1h', '0h', '99999999999999999999d', 'max_window = 1h', 'max_horizon = 1d', 'callerPrincipal', 'requestId', 'sessionId'],
  trace: [...COMMON, 'scope', 'entities', 'request_context', 'principal', 'resource', 'input', 'output', 'callerPrincipal', 'callerResource', 'requestId', 'sessionId', 'in',
    'request', 'response', 'error', 'decimal("1.5")', 'ip("::1")', 'datetime("2024-01-01T00:00:00Z")', 'duration("1h")', 'decimal(', 'ip(', 'datetime(', 'duration(',
    '1.5', '-0.0001', '922337203685477.5808', 'Fz::User::"u1"', 'Fz::Box::"b1"', 'Fz::Action::"Read"', '::request', '@0 ', '@-1 ', '\n', '\n@5 ', '{ }', '[ ]', 'a: 1', '"\\u{1F600}"', '"\\*"'],
};
/** Strings that lexers get wrong: quotes, escapes, NUL, a BOM, lone surrogates, odd line ends, long digit runs. */
const INTERESTING = ['"', '\\', '\\"', '\\\\', '\\u{', '\\u{1F600}', '\\u{110000}', '\\u{D800}', '\\u{}', '\\u{_1}', '\\x', '\\x80', '\\x7F', '\\0', '\\*', '\\q', '\0', '\uFEFF', '\uD800', '\uDFFF', '\uD83D\uDE00',
  '\r', '\r\n', '\u2028', '\u00a0', '\u0085', '\t', "'", '//', '/*', '*/', '::', '?x', '$x', '@', '@x', '?', '$', '#', '`', '~', '^', '|', '&', '\u00e9', '\u4e2d', '9'.repeat(40), '0'.repeat(25) + '1'];

const STRING_PIECES = ['a', 'b', '*', '\\*', '\\n', '\\t', '\\\\', '\\"', "\\'", '\\0', '\\x41', '\\u{1F600}', '\\u{e9}', '\u00e9', '\uD83D\uDE00', ' '];

/** [open, close] pairs that nest a sub-expression one level deeper. */
const WRAPS: Record<Target, [string, string][]> = {
  policy: [['(', ')'], ['[', ']'], ['{a: ', '}'], ['!(', ')'], ['-(', ')'], ['if ', ' then true else false'], ['if true then ', ' else false'], ['if true then true else ', ''],
    ['formerly within 1h (', ')'], ['previous within 1s (', ')'], ['formerly within 1m ', ''], ['!', ''], ['exists (v%i%: Long). (', ')'], ['(count for (t: Timepoint). where (tp(t) && ', ')) >= 0'],
    ['(sum v for (v: Long), (t: Timepoint). where (tp(t) && ', ')) >= 0'], ['count_within(1h, ', ') >= 0'], ['bind(n%i%, ', ', n%i% >= 0)'], ['f(', ')'], ['temporal { ', ' }'], ['[1].contains(', ')'],
    ['Fz::Action::"Login"::request{} since within 1h (', ')']],
  schema: [['Set<', '>'], ['{ a: ', ' }'], ['{ a?: ', ' }'], ['namespace N%i% { ', ' }'], ['[', ']'], ['(', ')']],
  'event-schema': [['{ f: ', ' }'], ['Set<', '>'], ['(', ')'], ['[', ']'], ['{ pin f: ', ' = context.a }']],
  trace: [['[', ']'], ['{ a: ', ' }'], ['-', ''], ['(', ')'], ['decimal(', ')'], ['{ "k": [', '] }']],
};
/** Operators that chain a span with copies of itself. */
const CHAINS: Record<Target, string[]> = {
  policy: [' && ', ' || ', ' + ', ' - ', ' * ', ', ', ' == ', ' since within 1h ', ' in ', ' has ', ' like ', '.', '::', ' when ', ' unless '],
  schema: [', ', '; ', '::', ' in ', ' = ', ' '],
  'event-schema': [', ', ' ', '.', '::', '\n'],
  trace: [', ', ' ', '\n', '.', '::', ': '],
};
const SUFFIXES: Record<Target, string[]> = {
  policy: ['.a', '["a"]', '.contains(1)', '.isEmpty()', '{ input.doc: "x" }', '{}', ' has a', '::A', '.a.b', '()', '(1)', ' is A', ' like "*"'],
  schema: ['::A', '?', ' tags String', ' in [A]', ' enum ["a"]', ', a'],
  'event-schema': ['.a', '::A', ', f: String', '(A)'],
  trace: ['.5', '::A', ', a: 1', '::request()', ' in [A::"b"]'],
};

// ---------------------------------------------------------------- mutations

/** How deep or how many times to repeat: usually small, occasionally as large as the configuration allows. */
function repetitions(rng: Rng, cfg: GenConfig): number {
  const r = rng.next();
  const n = r < 0.55 ? 1 + rng.int(4) : r < 0.85 ? 1 + rng.int(40) : r < 0.96 ? 1 + rng.int(400) : 1 + rng.int(6000);
  return Math.max(1, Math.min(n, cfg.maxNesting));
}
const numbered = (part: string, count: number, down: boolean): string => {
  if (!part.includes('%i%')) return part.repeat(count);
  let out = '';
  for (let k = 0; k < count; k++) out += part.replaceAll('%i%', String(down ? count - 1 - k : k));
  return out;
};

function longString(rng: Rng, cfg: GenConfig): string {
  const n = Math.min(repetitions(rng, cfg) * 4, 20_000);
  const pieces = [rng.pick(STRING_PIECES), rng.pick(STRING_PIECES), rng.pick(STRING_PIECES)];
  let out = '"';
  for (let i = 0; i < n; i++) out += pieces[rng.int(3)];
  return out + '"';
}

function mutateBytes(rng: Rng, s: string, target: Target, pool: Pool, cfg: GenConfig): string {
  const at = () => rng.int(s.length + 1);
  switch (rng.int(10)) {
    case 0: { // flip one bit of one character
      if (!s) return rng.pick(INTERESTING);
      const i = rng.int(s.length);
      return s.slice(0, i) + String.fromCharCode(s.charCodeAt(i) ^ (1 << rng.int(8))) + s.slice(i + 1);
    }
    case 1: { const i = at(); return s.slice(0, i) + String.fromCharCode(rng.chance(0.9) ? 32 + rng.int(95) : rng.int(0x10000)) + s.slice(i); }
    case 2: { const i = at(); return s.slice(0, i) + s.slice(i + 1 + rng.int(16)); }
    case 3: { // duplicate a span
      const i = at(), len = 1 + rng.int(64);
      const times = Math.min(repetitions(rng, cfg), Math.max(1, Math.floor(20_000 / len)));
      return s.slice(0, i) + s.slice(i, i + len).repeat(times + 1) + s.slice(i + len);
    }
    case 4: { const other = rng.pick(pool[target]); return s.slice(0, at()) + other.slice(rng.int(other.length + 1)); }
    case 5: return s.slice(0, at());
    case 6: case 7: { const i = at(); return s.slice(0, i) + rng.pick(INTERESTING) + s.slice(i); }
    case 8: { // replace a digit run with a boundary number or a very long one
      const runs = [...s.matchAll(/\d+/g)];
      if (!runs.length) return s + rng.pick(INTERESTING);
      const m = rng.pick(runs);
      const n = rng.pick(['0', '1', '9223372036854775807', '9223372036854775808', '18446744073709551616', '9007199254740993', '00', '9'.repeat(1 + rng.int(400)), '86400', '3600', '3601']);
      return s.slice(0, m.index) + n + s.slice(m.index + m[0].length);
    }
    default: { // swap two characters
      if (s.length < 2) return s;
      const i = rng.int(s.length), j = rng.int(s.length);
      const a = Math.min(i, j), b = Math.max(i, j);
      return a === b ? s : s.slice(0, a) + s[b] + s.slice(a + 1, b) + s[a] + s.slice(b + 1);
    }
  }
}

function mutateTokens(rng: Rng, s: string, target: Target, cfg: GenConfig): string {
  const toks = tokenize(s);
  if (!toks.length) return rng.pick(DICT[target]);
  const i = rng.int(toks.length);
  const spanText = (a: number, b: number) => join(toks.slice(a, b + 1));
  const replaceSpan = (a: number, b: number, text: string) => join(toks.slice(0, a)) + text + join(toks.slice(b + 1));
  switch (rng.int(12)) {
    case 0: { const j = rng.int(toks.length); const t = toks[i]!; toks[i] = toks[j]!; toks[j] = t; return join(toks); }
    case 1: { toks.splice(i, 0, ...Array<Tok>(Math.min(repetitions(rng, cfg), 2000)).fill(toks[i]!)); return join(toks); }
    case 2: { toks.splice(i, 1 + rng.int(3)); return join(toks); }
    case 3: { toks[i] = { k: 'punct', s: rng.pick(DICT[target]) }; return join(toks); }
    case 4: { toks.splice(i, 0, { k: 'punct', s: ` ${rng.pick(DICT[target])} ` }); return join(toks); }
    case 5: case 6: { // nest a balanced span N levels deep
      const span = balancedSpan(rng, toks);
      if (!span) return s;
      const [open, close] = rng.pick(WRAPS[target]);
      const n = repetitions(rng, cfg);
      return replaceSpan(span[0], span[1], numbered(open, n, false) + spanText(span[0], span[1]) + numbered(close, n, true));
    }
    case 7: { // chain a span with copies of itself
      const span = balancedSpan(rng, toks);
      if (!span) return s;
      const text = spanText(span[0], span[1]), op = rng.pick(CHAINS[target]);
      const n = Math.min(repetitions(rng, cfg), Math.max(1, Math.floor(30_000 / (text.length + op.length))));
      return replaceSpan(span[0], span[1], text + (op + text).repeat(n));
    }
    case 8: { // a prefix or suffix chain
      const span = balancedSpan(rng, toks);
      if (!span) return s;
      const n = Math.min(repetitions(rng, cfg), 10_000);
      const text = spanText(span[0], span[1]);
      return replaceSpan(span[0], span[1], rng.chance(0.5) ? text + rng.pick(SUFFIXES[target]).repeat(n) : rng.pick(['!', '-', '@a("b") ', '? ', '$', '.']).repeat(n) + text);
    }
    case 9: { // a long string with escapes, in place of a string token if there is one
      const strings = toks.map((t, k) => (t.k === 'str' ? k : -1)).filter((k) => k >= 0);
      const k = strings.length ? rng.pick(strings) : i;
      const str = longString(rng, cfg);
      toks[k] = { k: 'str', s: target === 'policy' && rng.chance(0.3) ? `"x" like ${str}` : str };
      return join(toks);
    }
    case 10: { // repeat a whole statement or line
      const ends = toks.map((t, k) => (t.s === ';' || t.s.includes('\n') ? k : -1)).filter((k) => k >= 0);
      if (!ends.length) return s + s;
      const e = rng.int(ends.length);
      const a = e === 0 ? 0 : ends[e - 1]! + 1, b = ends[e]!;
      const text = spanText(a, b);
      return replaceSpan(a, b, text.repeat(1 + Math.min(repetitions(rng, cfg), Math.max(1, Math.floor(30_000 / (text.length + 1))))));
    }
    default: { // replace an identifier with a name that collides with Object.prototype
      const ids = toks.map((t, k) => (t.k === 'id' ? k : -1)).filter((k) => k >= 0);
      if (!ids.length) return s;
      toks[rng.pick(ids)] = { k: 'id', s: rng.pick(HOSTILE_NAMES) };
      return join(toks);
    }
  }
}

/** The input for one iteration. Pure: the same arguments always give the same string. */
export function makeInput(target: Target, seed: number, iteration: number, pool: Pool, cfg: GenConfig = DEFAULT_CONFIG): string {
  const rng = makeRng(hash32(seed, target, iteration));
  let s: string;
  let mutations = 1;
  while (mutations < 6 && rng.chance(0.45)) mutations++;
  if (rng.chance(0.06)) {
    // A repeated-construct family at a random size, sometimes left as it is.
    const f = rng.pick(familiesFor(target).filter((x) => x.target === target));
    const unit = Math.max(1, expand({ ...f.recipe, count: 2 }).length - expand({ ...f.recipe, count: 1 }).length);
    s = expand({ ...f.recipe, count: Math.max(1, Math.min(repetitions(rng, cfg), 20_000, Math.floor(cfg.maxLength / unit))) });
    if (s.length > cfg.maxLength) s = s.slice(0, cfg.maxLength);
    if (rng.chance(0.5)) mutations = 0;
  } else s = rng.pick(pool[target]);
  for (let k = 0; k < mutations; k++) {
    s = rng.chance(0.4) ? mutateBytes(rng, s, target, pool, cfg) : mutateTokens(rng, s, target, cfg);
    if (s.length > cfg.maxLength) s = s.slice(0, cfg.maxLength);
  }
  return s;
}
