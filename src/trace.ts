/**
 * Events, and Dogwood's `.log` trace format.
 *
 * The reader follows the reference's (`interpreter/log_parse.rs`) step for
 * step, because what a trace line means is whatever the reference reads it
 * as: it splits on top-level commas and colons, and anything that is not a
 * recognised value form is a string. A line the reference reads must read
 * the same here, and a line it refuses must be refused here.
 */
import { DogwoodError } from './lexer.ts';
import { UnreadableValue } from './snapshot.ts';
import { entity, extension, uid, type Value } from './values.ts';

export type EntityUid = { type: string; id: string };
export interface EntityData { attrs: Map<string, Value>; parents: EntityUid[]; tags?: Map<string, Value> }

export interface Event {
  /** Seconds. Assign this at ingestion; never trust a client's clock. */
  ts: number;
  principal?: EntityUid;
  resource?: EntityUid;
  /** e.g. `Drupe::Action` */
  ns: string;
  action: string;
  kind: string;
  /** What goes into history and what predicates match. */
  logged: Map<string, Value>;
  /** The Cedar request context (`context.*`). */
  context: Map<string, Value>;
  entities: Map<string, EntityData>;
}

const fail = (m: string): never => { throw new DogwoodError(m); };

/** The reference's limit on the nesting of one value. */
const MAX_VALUE_DEPTH = 128;

/**
 * Longest line `parseTraceLine` reads, in UTF-16 code units: the reference's
 * bound on all the strings of one event together (`MAX_EVENT_STRING_LENGTH`
 * in snapshot.ts). The engine takes no event with more text than that, and
 * here the line's punctuation, white space and escapes count against the
 * same number. The reference's reader has no such bound; a longer line is
 * refused here before any of it is scanned.
 *
 * What a line costs is linear in its length: one pass per level of nesting
 * (at most 129 of them, `MAX_VALUE_DEPTH`), a few nanoseconds a character
 * each, plus the decoding of its escapes. test/trace-linearity.test.ts holds
 * that for a run of each kind of character at each place in a line.
 */
export const MAX_TRACE_LINE_LENGTH = 16 * 1024 * 1024;

// Rust's `char::is_whitespace` (Unicode White_Space). Not JavaScript's `\s`: that has U+FEFF and lacks U+0085.
const WS = '\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const FIRST_WS = new RegExp(`[${WS}]`);
// Trimmed by hand, from each end: `[ws]+$` as a regular expression is tried from every character of a run of
// spaces in the middle of the text, which is quadratic in the length of the run.
const isSpace = (c: string): boolean => FIRST_WS.test(c);
function trimStart(s: string): string {
  let i = 0;
  while (i < s.length && isSpace(s[i]!)) i++;
  return i ? s.slice(i) : s;
}
function trimEnd(s: string): string {
  let j = s.length;
  while (j > 0 && isSpace(s[j - 1]!)) j--;
  return j < s.length ? s.slice(0, j) : s;
}
const trim = (s: string): string => trimEnd(trimStart(s));
/** Index of the first white-space character of `s`; -1 if there is none. One character class, so one pass. */
const firstSpace = (s: string): number => s.search(FIRST_WS);

/** What a value position holds: a value, `null`, or text that claims an extension type Cedar does not accept. */
type Read = Value | UnreadableValue | null;

// Character codes the scanners below look for.
const QUOTE = 34, BACKSLASH = 92, OPEN_PAREN = 40, CLOSE_PAREN = 41, OPEN_BRACKET = 91, CLOSE_BRACKET = 93, OPEN_BRACE = 123, CLOSE_BRACE = 125;
/** +1 for an opening bracket of any kind, -1 for a closing one, 0 for anything else. The reference counts all three kinds as one. */
function bracket(c: number): number {
  return c === OPEN_PAREN || c === OPEN_BRACKET || c === OPEN_BRACE ? 1 : c === CLOSE_PAREN || c === CLOSE_BRACKET || c === CLOSE_BRACE ? -1 : 0;
}

/** Split on top-level occurrences of `delim`, ignoring those inside `()`, `[]`, `{}` or double quotes. */
function splitTopLevel(s: string, delim: string): string[] {
  const out: string[] = [];
  const d = delim.charCodeAt(0);
  let depth = 0, inStr = false, from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (inStr) {
      if (c === BACKSLASH) i++;
      else if (c === QUOTE) inStr = false;
    } else if (c === QUOTE) inStr = true;
    else if (c === d && depth === 0) { out.push(s.slice(from, i)); from = i + 1; }
    else depth += bracket(c);
  }
  out.push(s.slice(from));
  return out;
}
/** Split on the first top-level `delim`, or null. */
function splitTopLevelOnce(s: string, delim: string): [string, string] | null {
  const d = delim.charCodeAt(0);
  let depth = 0, inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (inStr) {
      if (c === BACKSLASH) i++;
      else if (c === QUOTE) inStr = false;
    } else if (c === QUOTE) inStr = true;
    else if (c === d && depth === 0) return [s.slice(0, i), s.slice(i + 1)];
    else depth += bracket(c);
  }
  return null;
}
/** Index of the `)` that closes an already-consumed `(`, honouring nesting and strings; -1 if there is none. */
function matchingParen(s: string): number {
  let depth = 0, inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (inStr) {
      if (c === BACKSLASH) i++;
      else if (c === QUOTE) inStr = false;
    } else if (c === QUOTE) inStr = true;
    else {
      const b = bracket(c);
      if (b < 0 && depth === 0 && c === CLOSE_PAREN) return i;
      depth += b;
    }
  }
  return -1;
}
/** Index of the `}` that matches the leading `{` of `s`; -1 if there is none. */
function matchingBrace(s: string): number {
  let depth = 0, inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (inStr) {
      if (c === BACKSLASH) i++;
      else if (c === QUOTE) inStr = false;
    } else if (c === QUOTE) inStr = true;
    else if (c === OPEN_BRACE) depth++;
    else if (c === CLOSE_BRACE && --depth === 0) return i;
  }
  return -1;
}
/** Index of the first top-level `target`; -1 if there is none. */
function topLevelChar(s: string, target: string): number {
  const t = target.charCodeAt(0);
  let depth = 0, inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (inStr) {
      if (c === BACKSLASH) i++;
      else if (c === QUOTE) inStr = false;
    } else if (c === QUOTE) inStr = true;
    else if (c === t && depth === 0) return i;
    else depth += bracket(c);
  }
  return -1;
}
/** Index of the first unescaped `"` of `s` at or after `from`; -1 if there is none. */
function findUnescapedQuote(s: string, from = 0): number {
  for (let i = from; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 92) i++;
    else if (c === 34) return i;
  }
  return -1;
}
/**
 * In `Ns::Type::"id"`, the index of the `::` before the id's opening quote:
 * the one whose string runs to the end of `s`. One pass in all: the search
 * from one `::"` stops at the next unescaped quote, which is no later than
 * the quote of the next `::"` (the character before that quote is a colon,
 * so it is never the second character of an escape).
 */
function findEntityQuoteOpen(s: string): number {
  for (let from = 0; ;) {
    const at = s.indexOf('::"', from);
    if (at < 0) return -1;
    if (findUnescapedQuote(s, at + 3) === s.length - 1) return at;
    from = at + 3;
  }
}
/** Is `s` exactly one double-quoted string literal? */
function isOneStringLiteral(s: string): boolean {
  return s.length >= 2 && s.charCodeAt(0) === 34 && findUnescapedQuote(s, 1) === s.length - 1;
}

const HEX = /^[0-9a-fA-F]$/;
/** A code point from hex digits as Rust's `u32::from_str_radix` and `char::from_u32` read them, or null. */
function scalar(hex: string): string | null {
  const m = /^\+?([0-9a-fA-F]+)$/.exec(hex);
  if (!m) return null;
  const digits = m[1]!.replace(/^0+(?=.)/, '');
  if (digits.length > 6) return null;
  const cp = parseInt(digits, 16);
  return cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? null : String.fromCodePoint(cp);
}
/**
 * Decode the reference's string escapes: `\" \\ \' \n \t \r \0`, `\u{…}` and
 * `\xHH`. Anything else after a backslash stays as it is written, backslash
 * included, as the reference leaves it.
 */
function unescape(s: string): string {
  let at = s.indexOf('\\');
  if (at < 0) return s;
  // Pieces, joined once at the end. Text between escapes is taken whole, and so is an escape that stays as written.
  const out: string[] = [];
  let from = 0;
  while (at >= 0) {
    /** What the escape at `at` stands for (undefined: itself), and the index of its last character. */
    let piece: string | undefined, last = at + 1;
    switch (s[last]) {
      case undefined: last = at; break;
      case '"': piece = '"'; break;
      case '\\': piece = '\\'; break;
      case '\'': piece = '\''; break;
      case 'n': piece = '\n'; break;
      case 't': piece = '\t'; break;
      case 'r': piece = '\r'; break;
      case '0': piece = '\0'; break;
      case 'u': {
        if (s[last + 1] !== '{') break;
        const end = s.indexOf('}', last + 2);
        if (end < 0) { last = s.length - 1; break; }
        const hex = s.slice(last + 2, end);
        piece = (hex.startsWith('_') ? null : scalar(hex.replace(/_/g, ''))) ?? undefined;
        last = end;
        break;
      }
      case 'x': {
        let hex = '';
        while (hex.length < 2 && last + 1 < s.length && HEX.test(s[last + 1]!)) hex += s[++last];
        piece = (hex ? scalar(hex) : null) ?? undefined;
        break;
      }
      default:
        // One character, which may be a surrogate pair.
        if (s.codePointAt(last)! > 0xffff) last++;
    }
    if (piece !== undefined) {
      if (at > from) out.push(s.slice(from, at));
      out.push(piece);
      from = last + 1;
    }
    at = s.indexOf('\\', last + 1);
  }
  if (from === 0) return s;
  if (from < s.length) out.push(s.slice(from));
  return out.join('');
}
function unquote(text: string): string {
  const s = trim(text);
  return unescape(s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s);
}

const I64 = /^[+-]?[0-9]+$/;
/** What Rust's `str::parse::<i64>` accepts, or null. */
function i64(s: string): bigint | null {
  if (!I64.test(s)) return null;
  const digits = s.replace(/^[+-]?0*(?=.)/, '');
  if (digits.length > 19) return null;
  const n = BigInt(s[0] === '+' ? s.slice(1) : s);
  return n >= -(2n ** 63n) && n < 2n ** 63n ? n : null;
}
/** Text with a point that Rust's `str::parse::<f64>` accepts: the reference keeps it as decimal text. */
const FLOAT = /^[+-]?(?:[0-9]+\.[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

const EXTENSIONS = ['datetime', 'duration', 'ip', 'decimal'] as const;
/** The value of an extension call, or the text itself when Cedar does not accept it. */
function extensionOf(name: typeof EXTENSIONS[number], arg: string, shown: string): Value | UnreadableValue {
  try { return extension(name, arg); } catch (e) {
    if (!(e instanceof DogwoodError)) throw e;
    return new UnreadableValue(name === 'ip' ? 'ipaddr' : name, shown);
  }
}

function value(text: string, depth: number): Read {
  if (depth > MAX_VALUE_DEPTH) fail(`logged value nested deeper than the limit of ${MAX_VALUE_DEPTH}`);
  const s = trim(text);
  if (s === 'null') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s.length >= 2 && s.startsWith('[') && s.endsWith(']')) {
    const items: Value[] = [];
    for (const part of splitTopLevel(s.slice(1, -1), ',')) {
      if (trim(part) !== '') items.push(present(value(part, depth + 1), 'a set element'));
    }
    return { k: 'set', items };
  }
  if (s.length >= 2 && s.startsWith('{') && s.endsWith('}')) {
    const fields = new Map<string, Value>();
    const seen = new Set<string>();
    for (const raw of splitTopLevel(s.slice(1, -1), ',')) {
      const part = trim(raw);
      if (part === '') continue;
      const kv = splitTopLevelOnce(part, ':') ?? fail(`object field \`${part}\` missing \`:\``);
      const k = unquote(kv[0]);
      const v = value(kv[1], depth + 1);
      if (seen.has(k)) fail(`record has a duplicate field \`${k}\``);
      seen.add(k);
      // A field written `null` is an absent field.
      if (v !== null) fields.set(k, v as Value);
    }
    return { k: 'record', fields };
  }
  if (s.includes('::') && s.endsWith('"')) {
    const q = findEntityQuoteOpen(s);
    if (q >= 0) return entity(s.slice(0, q), unquote(s.slice(q + 2)));
  }
  for (const name of EXTENSIONS) {
    if (!s.startsWith(name) || s[name.length] !== '(' || !s.endsWith(')') || s.length < name.length + 2) continue;
    const arg = trim(s.slice(name.length + 1, -1));
    if (isOneStringLiteral(arg)) {
      const inner = unquote(arg);
      return extensionOf(name, inner, name === 'decimal' ? inner : `${name}(${arg})`);
    }
  }
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) return unquote(s);
  const n = i64(s);
  if (n !== null) return { k: 'long', v: n };
  if (s.includes('.') && FLOAT.test(s)) return extensionOf('decimal', s, s);
  // Anything else is a string, as the reference reads a bare token.
  return s;
}
/** A value where `null` is not one. */
function present(v: Read, where: string): Value {
  if (v === null) fail(`null is not a value (${where})`);
  return v as Value;
}

/** `field: value, …`: the `scope(…)`, `request_context(…)` and logged groups. */
function args(src: string): Map<string, Value> {
  const out = new Map<string, Value>();
  const seen = new Set<string>();
  for (const raw of splitTopLevel(src, ',')) {
    const part = trim(raw);
    if (part === '') continue;
    const kv = splitTopLevelOnce(part, ':') ?? fail(`argument \`${part}\` missing \`:\``);
    const key = trim(kv[0]);
    const v = value(kv[1], 0);
    if (seen.has(key)) fail(`duplicate field \`${key}\``);
    seen.add(key);
    if (v !== null) out.set(key, v as Value);
  }
  return out;
}

/** `what` names the text in the error, and is only asked when there is one. */
function entityRef(text: string, what: () => string): EntityUid {
  const v = value(text, 0);
  if (v === null || typeof v !== 'object' || v.k !== 'entity') return fail(`${what()} is not an entity ref \`Ns::Type::"id"\``);
  return { type: v.type, id: v.id };
}

function entities(src: string): Map<string, EntityData> {
  const out = new Map<string, EntityData>();
  for (const raw of splitTopLevel(src, ',')) {
    const entry = trim(raw);
    if (entry === '') continue;
    const brace = topLevelChar(entry, '{');
    if (brace < 0) fail(`entities entry \`${entry}\` missing an attribute record \`{ ... }\``);
    const before = trimEnd(entry.slice(0, brace));
    if (!before.endsWith(':')) fail(`entities entry \`${entry}\` missing \`:\` before \`{\``);
    const name = trim(before.slice(0, -1));
    const record = entry.slice(brace);
    const close = matchingBrace(record);
    if (close < 0) fail(`entities entry \`${entry}\` has an unterminated \`{ ... }\``);
    const attrs = value(record.slice(0, close + 1), 0);
    if (attrs === null || typeof attrs !== 'object' || attrs.k !== 'record') return fail(`entities entry \`${name}\` value is not a \`{ ... }\` record`);
    const data: EntityData = { attrs: attrs.fields, parents: [] };
    const rest = trim(record.slice(close + 1));
    if (rest !== '') {
      if (!rest.startsWith('in')) fail(`entities entry \`${name}\` has trailing text after its record; expected \`in [ ... ]\`, found \`${rest}\``);
      const list = trimStart(rest.slice(2));
      if (list.length < 2 || !list.startsWith('[') || !list.endsWith(']')) fail(`entities entry \`${name}\` parents must be a bracketed list \`in [ ... ]\`, found \`${list}\``);
      for (const raw of splitTopLevel(list.slice(1, -1), ',')) {
        const item = trim(raw);
        if (item !== '') data.parents.push(entityRef(item, () => `entities entry \`${name}\` parent \`${item}\``));
      }
    }
    const key = uid(entityRef(name, () => `entities entry \`${name}\` key`));
    if (out.has(key)) fail(`entities envelope has a duplicate uid \`${name}\``);
    out.set(key, data);
  }
  return out;
}

/**
 * One line of a trace as an event. Throws `DogwoodError` on a line the
 * reference refuses to read.
 *
 * Two things the reference reads have no `Value` here. Text that claims to
 * be a decimal or an extension value but is not one Cedar accepts
 * (`1.50000`, `ip("999.0.0.1")`) is kept as an `UnreadableValue`, and the
 * engine refuses the event that holds it, as the reference refuses an event
 * that logs it. A timestamp beyond 2^53 is read (it is a 64-bit integer in
 * the reference) but is not a safe integer, and the engine refuses that too.
 */
export function parseTraceLine(text: string): Event {
  if (typeof text !== 'string') return fail('a trace line is text');
  if (text.length > MAX_TRACE_LINE_LENGTH) return fail(`a trace line longer than the limit of ${MAX_TRACE_LINE_LENGTH} characters`);
  const line = trim(text);
  if (!line.startsWith('@')) fail('timepoint must start with `@`');
  const gap = firstSpace(line);
  if (gap < 0) fail('expected whitespace after timestamp');
  const stamp = trim(line.slice(1, gap));
  const ts = i64(stamp);
  if (ts === null) return fail(`bad timestamp \`${stamp}\``);
  let after = trim(line.slice(gap + 1));

  const ev: Event = { ts: Number(ts), ns: '', action: '', kind: '', logged: new Map(), context: new Map(), entities: new Map() };
  if (after.startsWith('scope(')) {
    const rest = after.slice(6);
    const close = rest.indexOf(')');
    if (close < 0) fail('scope missing `)`');
    const scope = args(rest.slice(0, close));
    for (const k of ['principal', 'resource'] as const) {
      const v = scope.get(k);
      if (typeof v === 'object' && v.k === 'entity') ev[k] = { type: v.type, id: v.id };
    }
    after = trim(rest.slice(close + 1));
  }
  if (after.startsWith('entities(')) {
    const rest = after.slice(9);
    const close = matchingParen(rest);
    if (close < 0) fail('entities missing `)`');
    ev.entities = entities(rest.slice(0, close));
    after = trim(rest.slice(close + 1));
  }
  if (after.startsWith('request_context(')) {
    const rest = after.slice(16);
    const close = matchingParen(rest);
    if (close < 0) fail('request_context missing `)`');
    ev.context = args(rest.slice(0, close));
    after = trim(rest.slice(close + 1));
  }

  const open = after.indexOf('(');
  if (open < 0) fail('event missing `(`');
  const close = after.lastIndexOf(')');
  if (close < 0) fail('event missing `)`');
  if (open >= close) fail('event group `(` and `)` are out of order');
  const head = trim(after.slice(0, open));
  const q = head.indexOf('::"');
  if (q < 0) fail(`event head \`${head}\` is missing a quoted action id`);
  const idEnd = findUnescapedQuote(head.slice(q + 3));
  if (idEnd < 0) fail(`event head \`${head}\` has an unterminated action id`);
  ev.ns = head.slice(0, q);
  ev.action = unescape(head.slice(q + 3, q + 3 + idEnd));
  const tail = trim(head.slice(q + 3 + idEnd + 1));
  const kind = tail.startsWith('::') ? trim(tail.slice(2)) : '';
  if (kind === '') fail(`event head \`${head}\` is missing a \`::kind\` segment`);
  ev.kind = kind;
  ev.logged = args(after.slice(open + 1, close));
  return ev;
}

/** Every line of a trace, in order. Blank lines are skipped; there is no comment syntax. */
export function parseTrace(log: string): Event[] {
  const out: Event[] = [];
  const lines = (log.startsWith('\uFEFF') ? log.slice(1) : log).split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (trim(lines[i]!) === '') continue;
    try { out.push(parseTraceLine(lines[i]!)); } catch (e) {
      if (e instanceof DogwoodError) e.message = `line ${i + 1}: ${e.message}`;
      throw e;
    }
  }
  return out;
}
