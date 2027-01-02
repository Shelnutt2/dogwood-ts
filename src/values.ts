import { TEXT_PER_STEP, keySteps, textSteps, type Budget } from './budget.ts';
import { DogwoodError } from './lexer.ts';
import { TextSet } from './text-map.ts';

export type Value =
  | boolean
  | string
  | { k: 'long'; v: bigint }
  | { k: 'entity'; type: string; id: string }
  | { k: 'set'; items: Value[] }
  | { k: 'record'; fields: Map<string, Value> }
  | { k: 'decimal' | 'datetime' | 'duration'; v: bigint }
  | { k: 'ip'; v: bigint; prefix: number; bits: 32 | 128 };

/** A Cedar Long. Throws unless `v` is a `bigint` in the 64-bit signed range: a number, or anything wider, is no Long. */
export function long(v: bigint): Value {
  if (typeof v !== 'bigint' || v < -(2n ** 63n) || v >= 2n ** 63n) throw new DogwoodError(typeof v !== 'bigint' ? `a Long is built from a bigint, not a ${typeof v}` : 'a Long is a 64-bit signed integer');
  return { k: 'long', v };
}
export const entity = (type: string, id: string): Value => ({ k: 'entity', type, id });
/** A Cedar decimal from its text, e.g. `decimal("0.25")`: digits, a point, one to four digits. */
export const decimal = (text: string): { k: 'decimal'; v: bigint } => extension('decimal', text) as { k: 'decimal'; v: bigint };
export const uid = (e: { type: string; id: string }): string => `${e.type}::${JSON.stringify(e.id)}`;
export const kindOf = (v: Value): string => (typeof v === 'object' ? v.k : typeof v);

/** Characters of a text that is not what it should be that the error quotes: quoting all of a long one costs more than refusing it. */
const SHOWN = 200;
const bad = (what: string, s: string): never => { throw new DogwoodError(`invalid ${what}: ${s.length > SHOWN ? `${JSON.stringify(s.slice(0, SHOWN))}... (${s.length} characters)` : JSON.stringify(s)}`); };
const inRange = (v: bigint) => v >= -(2n ** 63n) && v < 2n ** 63n;
const DAY = 86_400_000n;

/**
 * The number a run of digits spells, or undefined when it has more than 19
 * significant digits. Such a number is outside every range checked here, and
 * converting a very long run of digits takes time that grows faster than its
 * length.
 */
function digits(text: string): bigint | undefined {
  let from = 0;
  while (from < text.length - 1 && text.charCodeAt(from) === 48) from++;
  return text.length - from > 19 ? undefined : BigInt(from ? text.slice(from) : text);
}

export function extension(name: string, s: string): Value {
  if (name === 'decimal') {
    const m = /^(-?)(\d+)\.(\d{1,4})$/.exec(s) ?? bad('decimal', s);
    const whole = digits(m[2]!);
    if (whole === undefined) return bad('decimal', s);
    const v = (whole * 10000n + BigInt(m[3]!.padEnd(4, '0'))) * (m[1] ? -1n : 1n);
    return inRange(v) ? { k: 'decimal', v } : bad('decimal', s);
  }
  if (name === 'datetime') {
    const m = /^(\d{4})-(\d\d)-(\d\d)(?:T(\d\d):(\d\d):(\d\d)(?:\.(\d{3}))?(Z|[+-]\d{4}))?$/.exec(s) ?? bad('datetime', s);
    const [y, mo, d, h, mi, se, ms] = [1, 2, 3, 4, 5, 6, 7].map((i) => Number(m[i] ?? 0)) as [number, number, number, number, number, number, number];
    const date = new Date(0);
    date.setUTCFullYear(y, mo - 1, d);
    date.setUTCHours(h, mi, se, ms);
    if (date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d || h > 23 || mi > 59 || se > 59) bad('datetime', s);
    let t = BigInt(date.getTime());
    const z = m[8];
    if (z && z !== 'Z') {
      const hh = Number(z.slice(1, 3)), mm = Number(z.slice(3));
      if (hh > 23 || mm > 59) bad('datetime', s);
      t -= BigInt((z[0] === '+' ? 1 : -1) * (hh * 60 + mm) * 60_000);
    }
    return { k: 'datetime', v: t };
  }
  if (name === 'duration') {
    const m = /^(-?)(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+)s)?(?:(\d+)ms)?$/.exec(s);
    if (!m || !m.slice(2).some((x) => x !== undefined)) return bad('duration', s);
    const mults = [DAY, 3_600_000n, 60_000n, 1000n, 1n];
    let total = 0n;
    for (let i = 0; i < mults.length; i++) {
      const part = m[i + 2];
      if (part === undefined) continue;
      const n = digits(part);
      if (n === undefined) return bad('duration', s);
      total += n * mults[i]!;
    }
    const v = total * (m[1] ? -1n : 1n);
    return inRange(v) ? { k: 'duration', v } : bad('duration', s);
  }
  if (name === 'ip') return parseIp(s);
  return bad('extension type', name);
}

function parseIp(s: string): Value {
  const [addr, pre, extra] = s.split('/');
  if (extra !== undefined || !addr) return bad('ip', s);
  const v4 = !addr.includes(':');
  const bits = v4 ? 32 : 128;
  const octets = (a: string): bigint => {
    const p = a.split('.');
    if (p.length !== 4 || p.some((x) => !/^(0|[1-9]\d{0,2})$/.test(x) || Number(x) > 255)) bad('ip', s);
    return p.reduce((acc, x) => (acc << 8n) | BigInt(x), 0n);
  };
  let v: bigint;
  if (v4) v = octets(addr);
  else {
    const halves = addr.split('::');
    if (halves.length > 2) return bad('ip', s);
    const groups = (h: string) => (h ? h.split(':') : []);
    const head = groups(halves[0]!), tail = groups(halves[1] ?? '');
    const fill = 8 - head.length - tail.length;
    if (halves.length === 1 ? fill !== 0 : fill < 1) return bad('ip', s);
    const all = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...tail];
    if (all.some((g) => !/^[0-9a-fA-F]{1,4}$/.test(g))) return bad('ip', s);
    v = all.reduce((acc, g) => (acc << 16n) | BigInt(`0x${g}`), 0n);
  }
  const prefix = pre === undefined ? bits : /^(0|[1-9]\d*)$/.test(pre) ? Number(pre) : -1;
  if (prefix < 0 || prefix > bits) return bad('ip', s);
  return { k: 'ip', v, prefix, bits: bits as 32 | 128 };
}

export function ipInRange(a: Value, b: Value): boolean {
  if (typeof a !== 'object' || typeof b !== 'object' || a.k !== 'ip' || b.k !== 'ip') throw new DogwoodError('isInRange needs two ip addresses');
  if (a.bits !== b.bits || a.prefix < b.prefix) return false;
  const shift = BigInt(b.bits - b.prefix);
  return a.v >> shift === b.v >> shift;
}

/** Comparing two strings of the same length reads them; short ones are part of the step that compares them. */
export function sameText(a: string, b: string, budget: Budget | undefined): boolean {
  if (a.length !== b.length) return false;
  if (budget && a.length > TEXT_PER_STEP) budget.charge(textSteps(a.length));
  return a === b;
}

/**
 * Cedar equality. With a `budget`, what the comparison costs beyond a
 * constant is charged to it: one step for every set member and record field
 * looked at, for every 256 characters of long strings compared, and for
 * every 64 of those made into keys (sets of more than 8).
 */
export function equals(a: Value, b: Value, budget?: Budget): boolean {
  if (typeof a !== 'object' || typeof b !== 'object') return typeof a === 'string' && typeof b === 'string' ? sameText(a, b, budget) : a === b;
  switch (a.k) {
    case 'entity': return b.k === 'entity' && sameText(a.type, b.type, budget) && sameText(a.id, b.id, budget);
    case 'set': return b.k === 'set' && sameMembers(a.items, b.items, budget);
    case 'record': {
      if (b.k !== 'record' || a.fields.size !== b.fields.size) return false;
      budget?.charge(a.fields.size);
      for (const [k, v] of a.fields) {
        // Finding a field by its name reads the name.
        if (budget && k.length > TEXT_PER_STEP) budget.charge(textSteps(k.length));
        const w = b.fields.get(k);
        if (w === undefined || !equals(v, w, budget)) return false;
      }
      return true;
    }
    case 'ip': return b.k === 'ip' && a.bits === b.bits && a.v === b.v && a.prefix === b.prefix;
    default: return a.k === b.k && a.v === (b as { v: bigint }).v;
  }
}

/** Sets up to this size are compared member against member; larger ones through their members' keys. */
const SMALL_SET = 8;

/** Whether two lists have the same members (either may repeat one). Linear in their sizes. */
function sameMembers(xs: readonly Value[], ys: readonly Value[], budget: Budget | undefined): boolean {
  budget?.charge(xs.length + ys.length);
  if (xs.length <= SMALL_SET && ys.length <= SMALL_SET) {
    return xs.every((x) => ys.some((y) => equals(x, y, budget))) && ys.every((y) => xs.some((x) => equals(x, y, budget)));
  }
  const keys: string[] = [], a = new TextSet();
  for (const x of xs) { const k = memberKey(x, budget); keys.push(k); a.add(k); }
  const b = memberKeys(ys, budget);
  if (a.size !== b.size) return false;
  for (const k of keys) if (!b.has(k)) return false;
  return true;
}

/**
 * Sort the keys of a set's members or a record's fields, which is what makes
 * the key of the whole the same in whatever order they were given. A sort
 * makes about n log n comparisons, and each may read two keys to their end
 * (keys that share a long prefix are the expensive ones), so that is what is
 * charged: a step for every 256 characters of key, log2 n times over.
 */
function sorted(keys: string[], budget: Budget | undefined): string[] {
  if (budget && keys.length > 1) {
    let chars = 0;
    for (const k of keys) chars += k.length;
    if (chars > TEXT_PER_STEP) budget.charge(Math.floor(chars / TEXT_PER_STEP) * Math.ceil(Math.log2(keys.length)));
  }
  return keys.sort();
}

/**
 * A text that two values share exactly when `equals` holds for them. Texts
 * inside it are written after their length, not quoted: quoting looks at
 * every character, and takes up to 60 ns for one it has to escape. Charges
 * one step per set member and record field, for long texts (`KEY_PER_STEP`:
 * whoever asked for the key looks it up, which hashes it), and for the sort
 * that puts members and fields in one order.
 */
export function valueKey(v: Value, budget?: Budget): string {
  if (typeof v === 'string') return keyText(v, budget);
  if (typeof v !== 'object') return v ? 'true' : 'false';
  switch (v.k) {
    case 'entity': return `e${keyText(v.type, budget)}${keyText(v.id, budget)}`;
    case 'set': {
      budget?.charge(v.items.length);
      // Members that repeat are dropped once they are in order, where equal keys are neighbours.
      const keys = sorted(v.items.map((x) => valueKey(x, budget)), budget);
      let n = 0;
      for (let i = 0; i < keys.length; i++) if (i === 0 || keys[i] !== keys[i - 1]) keys[n++] = keys[i]!;
      keys.length = n;
      return `[${keys.join(',')}]`;
    }
    case 'record': {
      budget?.charge(v.fields.size);
      return `{${sorted([...v.fields].map(([k, x]) => keyText(k, budget) + valueKey(x, budget)), budget).join(',')}}`;
    }
    case 'ip': return `i${v.bits}:${v.v}/${v.prefix}`;
    default: return `${v.k}${v.v}`;
  }
}
/** A text in a key: where it ends is known from its length. */
function keyText(s: string, budget: Budget | undefined): string {
  if (budget && s.length > TEXT_PER_STEP) budget.charge(keySteps(s.length));
  return `s${s.length}:${s}`;
}

/** The key of one member in `memberKeys`: as `valueKey`, without a length before the commonest member, a string. */
export function memberKey(v: Value, budget?: Budget): string {
  if (typeof v !== 'string') return `v${valueKey(v, budget)}`;
  if (budget && v.length > TEXT_PER_STEP) budget.charge(keySteps(v.length));
  return `s${v}`;
}
/** The keys of a list's members. The caller charges for the members themselves. */
export function memberKeys(items: readonly Value[], budget?: Budget): TextSet {
  const keys = new TextSet();
  for (const x of items) keys.add(memberKey(x, budget));
  return keys;
}

/**
 * Characters a `like` search reads for one step, and an extension
 * constructor of its argument. A power of two. Both read a character in 5 to
 * 15 ns (measured; a search follows the pattern's failure table as it goes, a
 * constructor tries the parts of its syntax in turn), where comparing two strings outright (`TEXT_PER_STEP`)
 * takes a small fraction of one: a step is about the same time either way
 * (test/incremental/measure.ts, `--only worst`).
 */
export const LIKE_CHARS_PER_STEP = 32;
const LIKE_SHIFT = 5;

/**
 * Cedar `like`: `*` matches any run of characters; `literalStars` are offsets
 * of `\\*` escapes. The pattern is cut at its wildcards: the first piece must
 * start the input, the last must end it, and the pieces between are found left
 * to right, each by a Knuth-Morris-Pratt search. The matcher therefore runs in
 * O(pattern + input) whatever the two are, with no regular expression and no
 * backtracking for hostile input to exploit. (Retrying from the last wildcard,
 * the usual loop, takes pattern x input steps on `*a*a*a...b` against `aaaa...`.)
 *
 * With a `budget`, what the match reads is charged to it, in proportion to
 * the work: a step for every 256 characters of the pattern and the input
 * (the two ends are compared outright), and a step for every
 * `LIKE_CHARS_PER_STEP` characters a search between two wildcards reads,
 * charged search by search.
 */
export function likeMatcher(pattern: string, literalStars: number[]): (s: string, budget?: Budget) => boolean {
  const literal = new Set(literalStars);
  const pieces: string[] = [];
  let from = 0;
  for (let i = 0; i < pattern.length; i++) {
    if (pattern.charCodeAt(i) === 42 && !literal.has(i)) { pieces.push(pattern.slice(from, i)); from = i + 1; }
  }
  pieces.push(pattern.slice(from));
  const charge = (s: string, budget: Budget | undefined): void => budget?.charge((pattern.length + s.length) >>> 8);
  if (pieces.length === 1) return (s, budget) => { charge(s, budget); return s === pattern; };
  const first = pieces[0]!, last = pieces[pieces.length - 1]!;
  // The pieces strictly between two wildcards: their characters, and their KMP failure tables.
  const middle = pieces.slice(1, -1).filter((p) => p.length > 0).map((p) => {
    const codes = new Uint16Array(p.length), fail = new Int32Array(p.length);
    for (let i = 0; i < p.length; i++) codes[i] = p.charCodeAt(i);
    for (let i = 1, k = 0; i < p.length; i++) {
      while (k > 0 && codes[i] !== codes[k]) k = fail[k - 1]!;
      if (codes[i] === codes[k]) k++;
      fail[i] = k;
    }
    return { codes, fail };
  });
  return (s, budget) => {
    charge(s, budget);
    if (s.length < first.length + last.length || !s.startsWith(first) || !s.endsWith(last)) return false;
    let at = first.length, read = 0;
    const end = s.length - last.length;
    for (const { codes, fail } of middle) {
      // The leftmost occurrence at or after `at` that ends by `end`: taking it leaves the most room for the rest.
      const m = codes.length;
      let k = 0, i = at;
      for (; i < end; i++) {
        const c = s.charCodeAt(i);
        while (k > 0 && c !== codes[k]) k = fail[k - 1]!;
        if (c === codes[k]) k++;
        if (k === m) break;
      }
      // What this search read, less what is carried to the next (under a step's worth).
      if (budget) { read += Math.min(i + 1, end) - at; if (read >= LIKE_CHARS_PER_STEP) { budget.charge(read >>> LIKE_SHIFT); read &= LIKE_CHARS_PER_STEP - 1; } }
      if (k !== m) return false;
      at = i + 1;
    }
    return true;
  };
}
