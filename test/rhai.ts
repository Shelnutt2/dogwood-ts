/**
 * An interpreter for the subset of Rhai that the Dogwood corpus's provider
 * scripts use. Test harness only: it is not part of the package.
 *
 * It reads a script as data and walks its tree. A script can reach nothing
 * but its own values and the three regex host functions the reference
 * registers: there is no I/O and no host object, and no script text is ever
 * compiled or run as JavaScript.
 *
 * It is strict in one direction. Anything it does not implement exactly is a
 * `RhaiUnsupported` error, never a guess, so a case can fail to run here but
 * cannot quietly run differently. `RhaiError` is the script failing the way
 * it would under the reference (which denies the request).
 *
 * See docs/providers.md for what running the corpus through this proves.
 */

/** The script failed, as it would in Rhai: the provider fails. */
export class RhaiError extends Error {}
/** The script needs something this interpreter does not implement: the case cannot be run here. */
export class RhaiUnsupported extends Error {}

/** A `rust_decimal` value: `m / 10^scale`. The scale is kept, as Rhai prints and returns it. */
export class Dec {
  m: bigint;
  scale: number;
  constructor(m: bigint, scale: number) { this.m = m; this.scale = scale; }
}
/** Unit is `null`; an integer is a `bigint` (i64); a map keeps its keys sorted, as Rhai's does. */
export type RhaiValue = null | boolean | bigint | string | Dec | RhaiValue[] | Map<string, RhaiValue>;

// The reference's sandbox stops a script at 1,000,000 operations, 64 call
// levels, 64 KiB strings and 4096-element arrays and maps. This interpreter
// does not count exactly as Rhai does, so it does not decide those cases: a
// script that gets within sight of a limit is unsupported here.
const MAX_OPERATIONS = 100_000;
const MAX_CALL_LEVELS = 32;
const MAX_STRING_BYTES = 16 * 1024;
const MAX_ARRAY = 1024;
const MAX_MAP = 1024;
const nearLimit = (what: string): never => { throw new RhaiUnsupported(`outside the supported Rhai subset: ${what}, too close to the reference's sandbox limit to decide here`); };

const unsupported = (what: string): never => { throw new RhaiUnsupported(`outside the supported Rhai subset: ${what}`); };
const raise = (what: string): never => { throw new RhaiError(what); };

// ---------------------------------------------------------------- lexer

interface Tok { k: 'id' | 'int' | 'str' | 'op' | 'eof'; v: string; pos: number }
const OPS = ['#{', '==', '!=', '<=', '>=', '&&', '||', '+=', '-=', '*=', '(', ')', '{', '}', '[', ']', ',', ';', ':', '.', '<', '>', '!', '+', '-', '*', '='];

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (src.startsWith('//', i)) { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (src.startsWith('/*', i)) unsupported('block comments');
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j]!)) j++;
      out.push({ k: 'id', v: src.slice(i, j), pos: i });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < src.length && /[0-9]/.test(src[j]!)) j++;
      if (/[A-Za-z_]/.test(src[j] ?? '') || (src[j] === '.' && /[0-9]/.test(src[j + 1] ?? ''))) unsupported(`the number literal at offset ${i}`);
      out.push({ k: 'int', v: src.slice(i, j), pos: i });
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1, s = '';
      for (;;) {
        const c = src[j];
        if (c === undefined || c === '\n') return unsupported(`the string literal at offset ${i}`);
        if (c === '"') break;
        if (c === '\\') {
          const e = src[j + 1];
          const known = ({ '"': '"', '\\': '\\', n: '\n', t: '\t', r: '\r' } as Record<string, string>)[e ?? ''];
          if (known === undefined) return unsupported(`the string escape \\${e} at offset ${j}`);
          s += known;
          j += 2;
        } else { s += c; j++; }
      }
      out.push({ k: 'str', v: s, pos: i });
      i = j + 1;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) return unsupported(`the character ${JSON.stringify(ch)} at offset ${i}`);
    out.push({ k: 'op', v: op, pos: i });
    i += op.length;
  }
  out.push({ k: 'eof', v: '', pos: src.length });
  return out;
}

// ---------------------------------------------------------------- parser

type Expr =
  | { t: 'lit'; v: RhaiValue }
  | { t: 'var'; name: string }
  | { t: 'array'; items: Expr[] }
  | { t: 'map'; fields: [string, Expr][] }
  | { t: 'unary'; op: '-' | '!'; e: Expr }
  | { t: 'bin'; op: string; l: Expr; r: Expr }
  | { t: 'prop'; e: Expr; name: string }
  | { t: 'index'; e: Expr; i: Expr }
  | { t: 'call'; name: string; args: Expr[]; method: boolean }
  | { t: 'if'; c: Expr; a: Stmt[]; b?: Stmt[] };
type Stmt =
  | { s: 'let'; name: string; e: Expr }
  | { s: 'assign'; target: Expr; op: '=' | '+=' | '-=' | '*='; e: Expr }
  | { s: 'return'; e?: Expr }
  | { s: 'for'; name: string; e: Expr; body: Stmt[] }
  /** `value`: the expression has no `;` after it, so it is its block's value when it is last. */
  | { s: 'expr'; e: Expr; value: boolean };
interface Fn { name: string; params: string[]; body: Stmt[] }

const RESERVED = new Set(['while', 'loop', 'do', 'until', 'break', 'continue', 'switch', 'throw', 'try', 'catch', 'import', 'export', 'as', 'private', 'const', 'this', 'is', 'in', 'global', 'fn', 'let', 'if', 'else', 'for', 'return', 'true', 'false']);
// Rhai's binary operator precedences, for the operators supported.
const PRECEDENCE: Record<string, number> = { '||': 30, '&&': 60, '==': 90, '!=': 90, '<': 130, '<=': 130, '>': 130, '>=': 130, '+': 150, '-': 150, '*': 180 };

function parse(src: string): Map<string, Fn> {
  const toks = lex(src);
  let p = 0;
  const peek = (o = 0) => toks[Math.min(p + o, toks.length - 1)]!;
  const is = (v: string, o = 0) => { const t = peek(o); return (t.k === 'op' || t.k === 'id') && t.v === v; };
  const eat = (v: string) => (is(v) ? (p++, true) : false);
  const expect = (v: string) => { if (!eat(v)) unsupported(`expected \`${v}\` at offset ${peek().pos}, found \`${peek().v}\``); };
  const ident = (): string => {
    const t = peek();
    if (t.k !== 'id' || RESERVED.has(t.v)) return unsupported(`expected a name at offset ${t.pos}, found \`${t.v}\``);
    p++;
    return t.v;
  };
  let depth = 0;
  const nested = <T>(f: () => T): T => { if (++depth > 64) unsupported('nesting deeper than 64 levels'); try { return f(); } finally { depth--; } };

  const block = (): Stmt[] => nested(() => {
    expect('{');
    const out: Stmt[] = [];
    while (!eat('}')) {
      if (eat(';')) continue;
      out.push(statement());
    }
    return out;
  });
  const statement = (): Stmt => {
    if (eat('let')) {
      const name = ident();
      expect('=');
      const e = expr(0);
      expect(';');
      return { s: 'let', name, e };
    }
    if (eat('return')) {
      if (eat(';')) return { s: 'return' };
      const e = expr(0);
      if (!is('}')) expect(';');
      return { s: 'return', e };
    }
    if (eat('for')) {
      const name = ident();
      expect('in');
      const e = expr(0);
      return { s: 'for', name, e, body: block() };
    }
    if (is('if')) {
      // A statement when something follows it; its block's value when it is last.
      const e = primary();
      const last = is('}');
      eat(';');
      return { s: 'expr', e, value: last };
    }
    const t = peek();
    if (t.k === 'id' && RESERVED.has(t.v) && t.v !== 'true' && t.v !== 'false') unsupported(`\`${t.v}\` at offset ${t.pos}`);
    const e = expr(0);
    for (const op of ['=', '+=', '-=', '*='] as const) {
      if (eat(op)) {
        if (e.t !== 'var' && e.t !== 'prop' && e.t !== 'index') unsupported(`assignment to that expression at offset ${t.pos}`);
        const value = expr(0);
        if (!is('}')) expect(';');
        return { s: 'assign', target: e, op, e: value };
      }
    }
    if (eat(';')) return { s: 'expr', e, value: false };
    if (!is('}')) unsupported(`expected \`;\` at offset ${peek().pos}, found \`${peek().v}\``);
    return { s: 'expr', e, value: true };
  };
  const expr = (min: number): Expr => nested(() => {
    let l = unary();
    for (;;) {
      const t = peek();
      const prec = t.k === 'op' ? PRECEDENCE[t.v] : undefined;
      if (prec === undefined || prec <= min) {
        if (prec === undefined && t.k === 'op' && !['=', '+=', '-=', '*=', ')', '}', ']', ',', ';', ':', '{'].includes(t.v)) unsupported(`the operator \`${t.v}\` at offset ${t.pos}`);
        if (t.k === 'id' && t.v === 'in') unsupported('the `in` operator');
        return l;
      }
      p++;
      l = { t: 'bin', op: t.v, l, r: expr(prec) };
    }
  });
  const unary = (): Expr => {
    if (eat('!')) return { t: 'unary', op: '!', e: unary() };
    if (eat('-')) {
      // Rhai reads `-1` as one literal.
      if (peek().k === 'int') return postfix({ t: 'lit', v: int(`-${toks[p++]!.v}`) });
      return { t: 'unary', op: '-', e: unary() };
    }
    return postfix(primary());
  };
  const int = (text: string): bigint => {
    const n = BigInt(text);
    return n < -(2n ** 63n) || n >= 2n ** 63n ? unsupported(`the integer literal ${text}`) : n;
  };
  const args = (): Expr[] => {
    const out: Expr[] = [];
    expect('(');
    while (!eat(')')) { out.push(expr(0)); if (!is(')')) expect(','); }
    return out;
  };
  const postfix = (e: Expr): Expr => {
    for (;;) {
      if (eat('.')) {
        const name = ident();
        e = is('(') ? { t: 'call', name, args: [e, ...args()], method: true } : { t: 'prop', e, name };
      } else if (eat('[')) {
        e = { t: 'index', e, i: expr(0) };
        expect(']');
      } else return e;
    }
  };
  const primary = (): Expr => {
    const t = peek();
    if (t.k === 'int') { p++; return { t: 'lit', v: int(t.v) }; }
    if (t.k === 'str') { p++; return { t: 'lit', v: t.v }; }
    if (eat('true')) return { t: 'lit', v: true };
    if (eat('false')) return { t: 'lit', v: false };
    if (eat('(')) {
      if (eat(')')) return { t: 'lit', v: null };
      const e = expr(0);
      expect(')');
      return e;
    }
    if (eat('[')) {
      const items: Expr[] = [];
      while (!eat(']')) { items.push(expr(0)); if (!is(']')) expect(','); }
      return { t: 'array', items };
    }
    if (eat('#{')) {
      const fields: [string, Expr][] = [];
      while (!eat('}')) {
        const k = peek();
        if (k.k !== 'str' && (k.k !== 'id' || RESERVED.has(k.v))) unsupported(`the map key at offset ${k.pos}`);
        p++;
        expect(':');
        if (fields.some(([name]) => name === k.v)) unsupported(`the repeated map key \`${k.v}\``);
        fields.push([k.v, expr(0)]);
        if (!is('}')) expect(',');
      }
      return { t: 'map', fields };
    }
    if (eat('if')) {
      const c = expr(0);
      const a = block();
      if (!eat('else')) return { t: 'if', c, a };
      if (is('if')) return { t: 'if', c, a, b: [{ s: 'expr', e: primary(), value: true }] };
      return { t: 'if', c, a, b: block() };
    }
    if (t.k === 'id' && !RESERVED.has(t.v)) {
      p++;
      return is('(') ? { t: 'call', name: t.v, args: args(), method: false } : { t: 'var', name: t.v };
    }
    return unsupported(`\`${t.v || 'end of script'}\` at offset ${t.pos}`);
  };

  const fns = new Map<string, Fn>();
  while (peek().k !== 'eof') {
    // A script is function definitions only.
    if (!eat('fn')) unsupported(`a statement outside a function, at offset ${peek().pos}`);
    const name = ident();
    const params: string[] = [];
    expect('(');
    while (!eat(')')) { params.push(ident()); if (!is(')')) expect(','); }
    if (new Set(params).size !== params.length) unsupported(`the repeated parameter of \`${name}\``);
    const key = `${name}/${params.length}`;
    if (fns.has(key)) unsupported(`the second definition of \`${name}\` with ${params.length} parameter(s)`);
    fns.set(key, { name, params, body: block() });
  }
  return fns;
}

// ---------------------------------------------------------------- values

const typeOf = (v: RhaiValue): string =>
  v === null ? '()' : typeof v === 'boolean' ? 'bool' : typeof v === 'bigint' ? 'i64' : typeof v === 'string' ? 'string' : v instanceof Dec ? 'decimal' : Array.isArray(v) ? 'array' : 'map';
const clone = (v: RhaiValue): RhaiValue =>
  Array.isArray(v) ? v.map(clone) : v instanceof Map ? new Map([...v].map(([k, x]) => [k, clone(x)])) : v;
const i64 = (n: bigint): bigint => (n < -(2n ** 63n) || n >= 2n ** 63n ? raise('integer overflow') : n);
const utf8Length = (s: string): number => Buffer.byteLength(s, 'utf8');
const checkString = (s: string): string => (utf8Length(s) > MAX_STRING_BYTES ? nearLimit('a long string') : s);

/** `rust_decimal`'s `from_str`: digits with an optional point, at most 28 fractional digits kept. */
function parseDecimal(text: string): Dec {
  const m = /^([+-]?)(\d+)(?:\.(\d*))?$/.exec(text);
  if (!m) return /^[+-]?(\d|\.\d)/.test(text) ? unsupported(`parse_decimal(${JSON.stringify(text)})`) : raise(`parse_decimal: invalid decimal ${JSON.stringify(text)}`);
  const frac = m[3] ?? '';
  if (frac.length > 28 || (m[2]! + frac).replace(/^0+/, '').length > 28) unsupported(`parse_decimal(${JSON.stringify(text)}): more digits than this interpreter models`);
  return new Dec(BigInt(m[2]! + frac) * (m[1] === '-' ? -1n : 1n), frac.length);
}
const asDec = (v: bigint | Dec): Dec => (v instanceof Dec ? v : new Dec(v, 0));
/** Both decimals at the larger of their scales. */
function aligned(a: Dec, b: Dec): [bigint, bigint, number] {
  const scale = Math.max(a.scale, b.scale);
  return [a.m * 10n ** BigInt(scale - a.scale), b.m * 10n ** BigInt(scale - b.scale), scale];
}
const isNumber = (v: RhaiValue): v is bigint | Dec => typeof v === 'bigint' || v instanceof Dec;

function equal(a: RhaiValue, b: RhaiValue): boolean {
  if (isNumber(a) && isNumber(b)) {
    if (typeof a === 'bigint' && typeof b === 'bigint') return a === b;
    const [x, y] = aligned(asDec(a), asDec(b));
    return x === y;
  }
  if (typeOf(a) !== typeOf(b)) return false;
  if (Array.isArray(a)) { const o = b as RhaiValue[]; return a.length === o.length && a.every((x, i) => equal(x, o[i]!)); }
  if (a instanceof Map) { const o = b as Map<string, RhaiValue>; return a.size === o.size && [...a].every(([k, x]) => o.has(k) && equal(x, o.get(k)!)); }
  return a === b;
}

// ---------------------------------------------------------------- regex host functions

/**
 * Translate a Rust `regex` pattern to a JavaScript one, for the part of the
 * syntax where the two mean the same. Anything else is unsupported, and so
 * is a pattern a backtracking matcher could take too long on.
 */
function compileRegex(pattern: string, textLength: number): RegExp {
  const bad = (what: string): never => unsupported(`the regex ${JSON.stringify(pattern)}: ${what}`);
  if (pattern.length > 256) bad('longer than 256 characters');
  let i = 0;
  let flags = 'u';
  if (pattern.startsWith('(?i)')) { flags += 'i'; i = 4; }
  let out = '';
  let unbounded = 0;
  const ESCAPABLE = '\\.+*?()[]{}^$|-/';
  const literal = (ch: string): string => (/[A-Za-z0-9 _@#%&=~`'",:;<>!-]/.test(ch) || ch.codePointAt(0)! > 0x7f ? ch : bad(`the character ${JSON.stringify(ch)}`));
  const escape = (inClass: boolean): string => {
    const e = pattern[i + 1] ?? '';
    i += 2;
    // JavaScript's `u` mode takes `\-` in a class only.
    if (e === '-') return inClass ? '\\-' : '-';
    if (ESCAPABLE.includes(e) && e !== '') return `\\${e}`;
    if (e === 'n' || e === 'r' || e === 't') return `\\${e}`;
    return bad(`the escape \\${e}`);
  };
  /** One atom; returns whether it may be quantified without risking slow matching. */
  const atom = (): boolean => {
    const ch = pattern[i]!;
    if (ch === '\\') { out += escape(false); return true; }
    if (ch === '.') { out += '[^\\n]'; i++; return true; }
    if (ch === '[') {
      i++;
      out += '[';
      if (pattern[i] === '^') { out += '^'; i++; }
      let n = 0;
      for (;; n++) {
        const c = pattern[i];
        if (c === undefined) return bad('an unclosed class');
        if (c === ']' && n > 0) { i++; break; }
        if (c === '[' || c === ']' || c === '^') return bad('a nested or unusual class');
        if ((c === '&' || c === '~' || c === '-') && pattern[i + 1] === c) return bad('a class set operation');
        if (c === '\\') out += escape(true);
        else if (c === '-') {
          // A range `a-z`, or a literal `-` at either end.
          const edge = n === 0 || pattern[i + 1] === ']';
          out += edge ? '\\-' : '-';
          i++;
        } else { out += c === '.' || c === '+' || c === '*' || c === '?' || c === '$' || c === '|' || c === '(' || c === ')' || c === '{' || c === '}' ? `\\${c}` : literal(c); i++; }
      }
      out += ']';
      return true;
    }
    if (ch === '(') {
      i++;
      out += '(?:';
      if (pattern.startsWith('?:', i)) i += 2;
      else if (pattern[i] === '?') return bad('a group flag or look-around');
      const simple = sequence(true);
      if (pattern[i] !== ')') return bad('an unclosed group');
      i++;
      out += ')';
      return simple;
    }
    out += literal(ch);
    i += ch.length;
    return true;
  };
  /** A sequence of alternatives; returns whether it has neither a quantifier nor an alternation. */
  const sequence = (inGroup: boolean): boolean => {
    let simple = true;
    while (i < pattern.length) {
      const ch = pattern[i]!;
      if (ch === ')') { if (inGroup) return simple; return bad('an unopened `)`'); }
      if (ch === '|') { out += '|'; i++; simple = false; continue; }
      if (ch === '^' || ch === '$') { out += ch; i++; continue; }
      if ('*+?{'.includes(ch)) return bad(`a misplaced \`${ch}\``);
      const quantifiable = atom();
      const q = /^(?:[*+?]|\{(\d{1,3})(,(\d{1,3})?)?\})/.exec(pattern.slice(i));
      if (q) {
        if (!quantifiable) bad('a quantifier on a group that itself repeats or alternates');
        if (q[1] !== undefined && q[3] !== undefined && Number(q[3]) < Number(q[1])) bad('a reversed repetition range');
        out += q[0];
        i += q[0].length;
        if (q[0] === '*' || q[0] === '+' || (q[2] !== undefined && q[3] === undefined)) unbounded++;
        if (pattern[i] === '?') { out += '?'; i++; }
        if ('*+{'.includes(pattern[i] ?? ' ')) bad('a repeated quantifier');
        simple = false;
      }
    }
    return simple;
  };
  sequence(false);
  // A backtracking matcher is polynomial here, of a degree bounded by the unbounded repetitions.
  if (unbounded > 0 && Math.max(textLength, 1) ** (unbounded + 1) > 1e8) bad('too slow to match safely against a text this long');
  return new RegExp(out, flags);
}

/** Non-overlapping matches, as Rust's `find_iter` yields them. */
function findAll(pattern: string, text: string, first: boolean): string[] {
  const compiled = compileRegex(pattern, text.length);
  const re = new RegExp(compiled.source, `${compiled.flags}g`);
  const out: string[] = [];
  let at = 0;
  let lastEnd = -1;
  while (at <= text.length) {
    re.lastIndex = at;
    const m = re.exec(text);
    if (!m) break;
    const end = m.index + m[0].length;
    const step = () => (text.codePointAt(end) ?? 0) > 0xffff ? 2 : 1;
    // An empty match right where the last match ended is not a match.
    if (m[0] === '' && m.index === lastEnd) { at = end + step(); continue; }
    out.push(m[0]);
    if (first) break;
    lastEnd = end;
    at = m[0] === '' ? end + step() : end;
  }
  return out;
}

// ---------------------------------------------------------------- evaluation

class Return { value: RhaiValue; constructor(value: RhaiValue) { this.value = value; } }

export class RhaiScript {
  private fns: Map<string, Fn>;
  private ops = 0;
  private levels = 0;

  /** Throws `RhaiUnsupported` if the script is not in the subset. */
  constructor(source: string) { this.fns = parse(source); }

  has(name: string, arity: number): boolean { return this.fns.has(`${name}/${arity}`); }

  /** Call a script function, as the reference's `call_fn` does. Each call has its own operation budget. */
  call(name: string, args: RhaiValue[]): RhaiValue {
    this.ops = 0;
    this.levels = 0;
    const f = this.fns.get(`${name}/${args.length}`) ?? raise(`Function not found: ${name} (${args.map(typeOf).join(', ')})`);
    return this.invoke(f, args);
  }

  private tick(): void { if (++this.ops > MAX_OPERATIONS) nearLimit('a long computation'); }

  private invoke(f: Fn, args: RhaiValue[]): RhaiValue {
    if (++this.levels > MAX_CALL_LEVELS) nearLimit('deep recursion');
    // A function sees its parameters only, each its own copy.
    const scope = [new Map(f.params.map((p, i) => [p, clone(args[i]!)]))];
    try {
      return this.block(f.body, scope, false);
    } catch (e) {
      if (e instanceof Return) return e.value;
      throw e;
    } finally { this.levels--; }
  }

  /** Run statements, in a new scope when `fresh`; the value is that of a last expression without `;`. */
  private block(body: Stmt[], scopes: Map<string, RhaiValue>[], fresh = true): RhaiValue {
    if (fresh) scopes.push(new Map());
    try {
      let value: RhaiValue = null;
      for (const st of body) {
        this.tick();
        value = null;
        switch (st.s) {
          case 'let': scopes.at(-1)!.set(st.name, this.evaluate(st.e, scopes)); break;
          case 'return': throw new Return(st.e ? this.evaluate(st.e, scopes) : null);
          case 'expr': { const v = this.evaluate(st.e, scopes); if (st.value) value = v; break; }
          case 'assign': this.assign(st, scopes); break;
          case 'for': {
            const items = this.evaluate(st.e, scopes);
            if (!Array.isArray(items)) return unsupported(`\`for\` over a ${typeOf(items)}`);
            for (const item of items) {
              scopes.push(new Map([[st.name, clone(item)]]));
              try { this.block(st.body, scopes); } finally { scopes.pop(); }
            }
            break;
          }
        }
      }
      return value;
    } finally { if (fresh) scopes.pop(); }
  }

  private lookup(name: string, scopes: Map<string, RhaiValue>[]): Map<string, RhaiValue> {
    for (let i = scopes.length - 1; i >= 0; i--) if (scopes[i]!.has(name)) return scopes[i]!;
    return raise(`Variable not found: ${name}`);
  }

  /** The stored (not copied) container an assignment or `push` changes. */
  private place(e: Expr, scopes: Map<string, RhaiValue>[]): RhaiValue {
    if (e.t === 'var') return this.lookup(e.name, scopes).get(e.name)!;
    if (e.t === 'prop') {
      const o = this.place(e.e, scopes);
      return o instanceof Map ? o.get(e.name) ?? null : raise(`Unknown property '${e.name}' for ${typeOf(o)}`);
    }
    if (e.t === 'index') return this.at(this.place(e.e, scopes), this.evaluate(e.i, scopes));
    return unsupported('changing a value that is not a variable, a property or an element');
  }

  private at(o: RhaiValue, i: RhaiValue): RhaiValue {
    if (o instanceof Map) return typeof i === 'string' ? o.get(i) ?? null : raise(`a map is indexed by a string, not ${typeOf(i)}`);
    if (Array.isArray(o)) {
      if (typeof i !== 'bigint') return raise(`an array is indexed by an integer, not ${typeOf(i)}`);
      const n = Number(i < 0n ? BigInt(o.length) + i : i);
      return n >= 0 && n < o.length ? o[n]! : raise(`Array index ${i} out of bounds`);
    }
    return typeof o === 'string' ? unsupported('indexing a string') : raise(`cannot index a ${typeOf(o)}`);
  }

  private assign(st: Extract<Stmt, { s: 'assign' }>, scopes: Map<string, RhaiValue>[]): void {
    const t = st.target;
    let v = this.evaluate(st.e, scopes);
    if (st.op !== '=') v = this.binary(st.op[0]!, clone(this.place(t, scopes)), v);
    if (t.t === 'var') { this.lookup(t.name, scopes).set(t.name, v); return; }
    const o = this.place(t.t === 'prop' || t.t === 'index' ? t.e : t, scopes);
    if (t.t === 'prop') {
      if (!(o instanceof Map)) return raise(`Unknown property '${t.name}' for ${typeOf(o)}`);
      this.setKey(o, t.name, v);
    } else if (t.t === 'index') {
      const i = this.evaluate(t.i, scopes);
      if (o instanceof Map) { if (typeof i !== 'string') return raise('a map is indexed by a string'); this.setKey(o, i, v); }
      else if (Array.isArray(o)) {
        if (typeof i !== 'bigint') return raise('an array is indexed by an integer');
        const n = Number(i < 0n ? BigInt(o.length) + i : i);
        if (n < 0 || n >= o.length) return raise(`Array index ${i} out of bounds`);
        o[n] = v;
      } else return raise(`cannot index a ${typeOf(o)}`);
    }
  }
  private setKey(m: Map<string, RhaiValue>, k: string, v: RhaiValue): void {
    if (!m.has(k) && m.size >= MAX_MAP) nearLimit('a large map');
    m.set(k, v);
  }

  private binary(op: string, l: RhaiValue, r: RhaiValue): RhaiValue {
    if (op === '==') return equal(l, r);
    if (op === '!=') return !equal(l, r);
    if (op === '+' || op === '-' || op === '*') {
      if (typeof l === 'bigint' && typeof r === 'bigint') return i64(op === '+' ? l + r : op === '-' ? l - r : l * r);
      if (isNumber(l) && isNumber(r) && op !== '*') {
        const [x, y, scale] = aligned(asDec(l), asDec(r));
        const m = op === '+' ? x + y : x - y;
        return m.toString().replace('-', '').length > 28 ? unsupported('a decimal result of more than 28 digits') : new Dec(m, scale);
      }
      if (op === '+' && typeof l === 'string' && typeof r === 'string') return checkString(l + r);
      return unsupported(`\`${op}\` on ${typeOf(l)} and ${typeOf(r)}`);
    }
    // Ordering.
    let c: number;
    if (isNumber(l) && isNumber(r)) { const [x, y] = aligned(asDec(l), asDec(r)); c = x < y ? -1 : x > y ? 1 : 0; }
    else if (typeof l === 'string' && typeof r === 'string') {
      // Rust orders strings by bytes, which is code point order.
      const a = [...l].map((ch) => ch.codePointAt(0)!), b = [...r].map((ch) => ch.codePointAt(0)!);
      let k = 0;
      while (k < a.length && k < b.length && a[k] === b[k]) k++;
      c = k === a.length ? (k === b.length ? 0 : -1) : k === b.length ? 1 : a[k]! < b[k]! ? -1 : 1;
    } else return unsupported(`\`${op}\` on ${typeOf(l)} and ${typeOf(r)}`);
    return op === '<' ? c < 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : c >= 0;
  }

  private evaluate(e: Expr, scopes: Map<string, RhaiValue>[]): RhaiValue {
    this.tick();
    switch (e.t) {
      case 'lit': return e.v;
      case 'var': return clone(this.lookup(e.name, scopes).get(e.name)!);
      case 'array': {
        if (e.items.length > MAX_ARRAY) nearLimit('a large array');
        return e.items.map((x) => this.evaluate(x, scopes));
      }
      case 'map': {
        if (e.fields.length > MAX_MAP) nearLimit('a large map');
        // Rhai's map is ordered by key.
        const out = new Map<string, RhaiValue>();
        for (const [k, x] of e.fields) out.set(k, this.evaluate(x, scopes));
        return out;
      }
      case 'unary': {
        const v = this.evaluate(e.e, scopes);
        if (e.op === '!') return typeof v === 'boolean' ? !v : unsupported(`\`!\` on a ${typeOf(v)}`);
        if (typeof v === 'bigint') return i64(-v);
        return v instanceof Dec ? new Dec(-v.m, v.scale) : unsupported(`\`-\` on a ${typeOf(v)}`);
      }
      case 'bin': {
        if (e.op === '&&' || e.op === '||') {
          const l = this.evaluate(e.l, scopes);
          if (typeof l !== 'boolean') return unsupported(`\`${e.op}\` on a ${typeOf(l)}`);
          if (l === (e.op === '||')) return l;
          const r = this.evaluate(e.r, scopes);
          return typeof r === 'boolean' ? r : unsupported(`\`${e.op}\` on a ${typeOf(r)}`);
        }
        return this.binary(e.op, this.evaluate(e.l, scopes), this.evaluate(e.r, scopes));
      }
      case 'prop': {
        const o = this.evaluate(e.e, scopes);
        return o instanceof Map ? o.get(e.name) ?? null : raise(`Unknown property '${e.name}' - a getter is not registered for type '${typeOf(o)}'`);
      }
      case 'index': return this.at(this.evaluate(e.e, scopes), this.evaluate(e.i, scopes));
      case 'if': {
        const c = this.evaluate(e.c, scopes);
        if (typeof c !== 'boolean') return raise(`the condition of \`if\` is a ${typeOf(c)}, not a bool`);
        return c ? this.block(e.a, scopes) : e.b ? this.block(e.b, scopes) : null;
      }
      case 'call': return this.callExpr(e, scopes);
    }
  }

  private callExpr(e: Extract<Expr, { t: 'call' }>, scopes: Map<string, RhaiValue>[]): RhaiValue {
    // `x.push(v)` changes `x` itself.
    if (e.method && e.name === 'push' && e.args.length === 2) {
      const target = this.place(e.args[0]!, scopes);
      if (!Array.isArray(target)) return unsupported(`push on a ${typeOf(target)}`);
      if (target.length >= MAX_ARRAY) return nearLimit('a large array');
      target.push(this.evaluate(e.args[1]!, scopes));
      return null;
    }
    const args = e.args.map((x) => this.evaluate(x, scopes));
    // Rhai binds `this` when a script function is called as a method, which is not modelled.
    if (e.method && [...this.fns.values()].some((f) => f.name === e.name)) return unsupported(`calling the script function \`${e.name}\` as a method`);
    const user = this.fns.get(`${e.name}/${args.length}`);
    if (user) return this.invoke(user, args);
    const [a, b] = args;
    const types = args.map(typeOf).join(', ');
    const notFound = (): never => raise(`Function not found: ${e.name} (${types})`);
    const arity = (n: number) => { if (args.length !== n) unsupported(`${e.name} with ${args.length} argument(s)`); };
    switch (e.name) {
      case 'type_of': arity(1); return typeOf(a!);
      case 'parse_decimal': arity(1); return typeof a === 'string' ? parseDecimal(a) : notFound();
      case 'to_lower': {
        arity(1);
        if (typeof a !== 'string') return notFound();
        // Rust and JavaScript agree on lower-casing ASCII; beyond it, in a few characters they do not.
        return /^[\x00-\x7f]*$/.test(a) ? a.toLowerCase() : unsupported('to_lower of non-ASCII text');
      }
      case 'len':
        arity(1);
        if (typeof a === 'string') return BigInt([...a].length);
        if (Array.isArray(a)) return BigInt(a.length);
        return a instanceof Map ? BigInt(a.size) : notFound();
      case 'contains':
        arity(2);
        if (typeof a === 'string') return typeof b === 'string' ? a.includes(b) : unsupported(`contains(string, ${typeOf(b!)})`);
        if (Array.isArray(a)) return a.some((x) => equal(x, b!));
        if (a instanceof Map) return typeof b === 'string' ? a.has(b) : notFound();
        return notFound();
      case 'keys': arity(1); return a instanceof Map ? [...a.keys()].sort(byBytes) : notFound();
      case 'values': arity(1); return a instanceof Map ? [...a].sort(([x], [y]) => byBytes(x, y)).map(([, v]) => clone(v)) : notFound();
      case 'regex_is_match': case 'regex_find': case 'regex_count': {
        arity(2);
        if (typeof a !== 'string' || typeof b !== 'string') return notFound();
        const found = findAll(a, b, e.name !== 'regex_count');
        return e.name === 'regex_is_match' ? found.length > 0 : e.name === 'regex_find' ? found[0] ?? '' : BigInt(found.length);
      }
      default: return unsupported(`the function \`${e.name}\` (${types})`);
    }
  }
}

/** Rust's `str` order: by UTF-8 bytes, which is by code point. */
function byBytes(a: string, b: string): number {
  const x = [...a], y = [...b];
  for (let i = 0; i < x.length && i < y.length; i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d) return d;
  }
  return x.length - y.length;
}
