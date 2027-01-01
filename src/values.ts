import { DogwoodError } from './lexer.ts';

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

const bad = (what: string, s: string): never => { throw new DogwoodError(`invalid ${what}: ${JSON.stringify(s)}`); };
const inRange = (v: bigint) => v >= -(2n ** 63n) && v < 2n ** 63n;
const DAY = 86_400_000n;

export function extension(name: string, s: string): Value {
  if (name === 'decimal') {
    const m = /^(-?)(\d+)\.(\d{1,4})$/.exec(s) ?? bad('decimal', s);
    const v = BigInt(m[2]! + m[3]!.padEnd(4, '0')) * (m[1] ? -1n : 1n);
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
    const v = mults.reduce((a, k, i) => a + BigInt(m[i + 2] ?? 0) * k, 0n) * (m[1] ? -1n : 1n);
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

export function equals(a: Value, b: Value): boolean {
  if (typeof a !== 'object' || typeof b !== 'object') return a === b;
  switch (a.k) {
    case 'entity': return b.k === 'entity' && a.type === b.type && a.id === b.id;
    case 'set': return b.k === 'set' && a.items.every((x) => b.items.some((y) => equals(x, y))) && b.items.every((y) => a.items.some((x) => equals(x, y)));
    case 'record': return b.k === 'record' && a.fields.size === b.fields.size && [...a.fields].every(([k, v]) => b.fields.has(k) && equals(v, b.fields.get(k)!));
    case 'ip': return b.k === 'ip' && a.bits === b.bits && a.v === b.v && a.prefix === b.prefix;
    default: return a.k === b.k && a.v === (b as { v: bigint }).v;
  }
}

/**
 * Cedar `like`: `*` matches any run of characters; `literalStars` are offsets
 * of `\*` escapes. Returns a matcher that runs in O(pattern x input) with no
 * regular expression, so hostile input cannot cause catastrophic backtracking.
 */
export function likeMatcher(pattern: string, literalStars: number[]): (s: string) => boolean {
  const isStar = (i: number) => pattern[i] === '*' && !literalStars.includes(i);
  return (s) => {
    let p = 0, i = 0, star = -1, mark = 0;
    while (i < s.length) {
      if (p < pattern.length && isStar(p)) { star = p++; mark = i; }
      else if (p < pattern.length && pattern[p] === s[i]) { p++; i++; }
      else if (star >= 0) { p = star + 1; i = ++mark; }
      else return false;
    }
    while (p < pattern.length && isStar(p)) p++;
    return p === pattern.length;
  };
}
