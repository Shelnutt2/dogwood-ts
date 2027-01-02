import { Cursor, DogwoodError, lex } from './lexer.ts';
import { own } from './own.ts';
import type { ActionScope, Binder, Cond, EntityScope, Expr, Macro, MacroArg, NamedArg, Policy, PolicyFile, Sigil, Term, Window } from './ast.ts';
import { entity, extension, likeMatcher, long } from './values.ts';
import { POLICY_KEYWORDS, TEMPORAL_KEYWORDS, checkNesting, checkTreeDepth } from './limits.ts';

const UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;

function intLit(c: Cursor, negative: boolean): bigint {
  const t = c.next();
  const n = BigInt(t.v) * (negative ? -1n : 1n);
  if (n < I64_MIN || n > I64_MAX) throw new DogwoodError(`integer out of range at ${t.pos}`);
  return n;
}
function str(c: Cursor): string {
  if (c.peek().k !== 'string') c.fail('expected a string');
  if (own(c.peek(), 'stars')) c.fail('`\\*` is only a valid escape in a `like` pattern');
  return c.next().v;
}

/** `A::B::"id"` -> entity type and id. */
function entityRef(c: Cursor): { type: string; id: string } {
  const parts = [c.ident()];
  c.expect('::');
  while (c.peek().k === 'ident') { parts.push(c.ident()); c.expect('::'); }
  return { type: parts.join('::'), id: str(c) };
}

/** Is the cursor at `Ns::Action::"x"` (an entity), and is it followed by `::kind{` (a predicate)? */
function lookRef(c: Cursor): 'entity' | 'predicate' | null {
  let o = 0;
  while (c.peek(o).k === 'ident' && c.is('::', o + 1)) {
    o += 2;
    if (c.peek(o).k === 'string') return c.is('::', o + 1) && c.peek(o + 2).k === 'ident' && c.is('{', o + 3) ? 'predicate' : 'entity';
  }
  return null;
}

// ---------------------------------------------------------------- Cedar expressions

function expr(c: Cursor): Expr {
  // `if::F(...)` and `if::T::"x"` are names: nothing that starts with `::` is a condition.
  if (c.is('if') && !c.is('::', 1)) {
    c.next();
    const cond = expr(c); c.expect('then');
    const a = expr(c); c.expect('else');
    return { t: 'if', c: cond, a, b: expr(c) };
  }
  let l = and(c);
  while (c.eat('||')) l = { t: 'or', l, r: and(c) };
  return l;
}
function and(c: Cursor): Expr {
  let l = rel(c);
  while (c.eat('&&')) l = { t: 'and', l, r: rel(c) };
  return l;
}
function rel(c: Cursor): Expr {
  const l = add(c);
  if (c.eat('has')) {
    if (c.peek().k === 'string') return { t: 'has', e: l, path: [str(c)] };
    if (c.is('true') || c.is('false')) c.fail('invalid right-hand side of `has`: expected an attribute name, a dotted path such as `a.b`, or a quoted name (quote a name that is `true` or `false`)');
    const path = [c.ident()];
    while (c.eat('.')) path.push(c.ident());
    return { t: 'has', e: l, path };
  }
  if (c.eat('like')) {
    if (c.peek().k !== 'string') c.fail('expected a pattern');
    const p = c.next();
    const stars = own(p, 'stars') ?? [];
    return { t: 'like', e: l, matches: likeMatcher(p.v, stars), pattern: p.v, stars };
  }
  if (c.eat('is')) {
    const parts = [c.ident()];
    while (c.eat('::')) parts.push(c.ident());
    return { t: 'is', e: l, type: parts.join('::'), in: c.eat('in') ? add(c) : undefined };
  }
  for (const op of ['==', '!=', '<=', '>=', '<', '>', 'in']) {
    if (c.eat(op)) return { t: 'bin', op, l, r: add(c) };
  }
  return l;
}
function add(c: Cursor): Expr {
  let l = mult(c);
  while (c.is('+') || c.is('-')) { const op = c.next().v; l = { t: 'bin', op, l, r: mult(c) }; }
  return l;
}
function mult(c: Cursor): Expr {
  let l = unary(c);
  while (c.is('*') || c.is('/') || c.is('%')) {
    const op = c.next().v;
    if (op !== '*') throw new DogwoodError(`Cedar has no '${op}' operator`);
    l = { t: 'bin', op, l, r: unary(c) };
  }
  return l;
}
function unary(c: Cursor): Expr {
  // A run of `!` or a run of `-`, never a mix (`!-x` needs parentheses), then one operand.
  const sign = c.is('!') ? '!' : c.is('-') ? '-' : null;
  if (!sign) return member(c, primary(c));
  let n = 0;
  while (c.eat(sign)) n++;
  let e: Expr;
  // The innermost `-` folds into a number only when the number is the whole operand:
  // `-5.x` is `-(5.x)`, so `-9223372036854775808.x` is out of range.
  if (sign === '-' && c.peek().k === 'int' && !c.is('.', 1) && !c.is('[', 1) && !c.is('(', 1)) { e = { t: 'lit', v: long(intLit(c, true)) }; n--; }
  else e = member(c, primary(c));
  for (; n > 0; n--) e = sign === '!' ? { t: 'not', e } : { t: 'neg', e };
  return e;
}
function args(c: Cursor): Expr[] {
  const out: Expr[] = [];
  c.expect('(');
  if (c.is(',') && c.is(')', 1)) c.next();
  while (!c.eat(')')) { out.push(expr(c)); if (!c.is(')')) c.expect(','); }
  return out;
}
function member(c: Cursor, e: Expr): Expr {
  for (;;) {
    if (c.eat('.')) {
      const name = c.ident();
      e = c.is('(') ? { t: 'method', e, name, args: args(c) } : { t: 'attr', e, name };
    } else if (c.eat('[')) {
      let parens = 0;
      while (c.eat('(')) parens++;
      e = { t: 'attr', e, name: str(c) };
      for (; parens > 0; parens--) c.expect(')');
      c.expect(']');
    } else return e;
  }
}
function primary(c: Cursor): Expr {
  const t = c.peek();
  if (t.k === 'int') return { t: 'lit', v: long(intLit(c, false)) };
  if (t.k === 'string') return { t: 'lit', v: str(c) };
  if (t.k === 'param') { c.next(); return { t: 'slot', name: t.v }; }
  if (c.eat('(')) { const e = expr(c); c.expect(')'); return e; }
  if (c.eat('[')) {
    const items: Expr[] = [];
    if (c.is(',') && c.is(']', 1)) c.next();
    while (!c.eat(']')) { items.push(expr(c)); if (!c.is(']')) c.expect(','); }
    return { t: 'set', items };
  }
  if (c.eat('{')) {
    const fields: [string, Expr][] = [];
    const keys = new Set<string>();
    if (c.is(',') && c.is('}', 1)) c.next();
    while (!c.eat('}')) {
      // A key is a name or a string; `true` and `false` are literals, not names.
      if ((c.peek().k !== 'string' && c.peek().k !== 'ident') || c.is('true') || c.is('false')) c.fail('record keys must be identifiers or string literals');
      const k = c.peek().k === 'string' ? str(c) : c.ident();
      c.expect(':');
      if (keys.has(k)) c.fail(`duplicate record key ${k}`);
      keys.add(k);
      fields.push([k, expr(c)]);
      if (!c.is('}')) c.expect(',');
    }
    return { t: 'record', fields };
  }
  if (t.k !== 'ident') c.fail('expected an expression');
  if (t.v === 'temporal' && c.is('{', 1)) {
    c.next(); c.expect('{');
    temporalNesting(c);
    const body = condition(c);
    c.expect('}');
    checkTreeDepth(body, 'cond', 'temporal expression');
    return { t: 'temporal', cond: body };
  }
  if (t.v === 'true' || t.v === 'false') { c.next(); return { t: 'lit', v: t.v === 'true' }; }
  // Followed by `::` or `(` these four are ordinary names (an entity type, a provider namespace, a macro).
  if ((t.v === 'principal' || t.v === 'action' || t.v === 'resource' || t.v === 'context') && !c.is('::', 1) && !c.is('(', 1)) {
    c.next();
    return { t: 'var', name: t.v };
  }
  if (lookRef(c)) { const r = entityRef(c); return { t: 'lit', v: entity(r.type, r.id) }; }
  // `if` is a name only as the first segment of a qualified one; a macro named `if` cannot be called.
  if (t.v === 'if' && !c.is('::', 1)) c.fail(`unknown name 'if'`);
  const parts = [c.ident()];
  while (c.eat('::')) parts.push(c.ident());
  if (!c.is('(')) c.fail(`unknown name '${parts.join('::')}'`);
  const name = parts.join('::');
  const a = args(c);
  // Any namespace-qualified call is an information-provider invocation (as in the reference).
  if (parts.length > 1) return { t: 'pcall', name, args: a };
  if (['decimal', 'datetime', 'duration', 'ip'].includes(name)) {
    const only = a[0];
    if (a.length === 1 && only?.t === 'lit' && typeof only.v === 'string') {
      const folded = attempt(c, () => extension(name, only.v as string));
      if (folded !== null) return { t: 'lit', v: folded, ext: [name, only.v as string] };
    }
    return { t: 'ext', name, args: a };
  }
  return { t: 'call', name, args: a };
}

// ---------------------------------------------------------------- temporal

/**
 * Names that never call a macro: followed by `(` they are the built-in form,
 * or nothing (`reserved_call_name` in the reference's temporal grammar, the
 * same list as its `RESERVED_MACRO_NAMES`).
 */
export const RESERVED_CALL_NAMES: ReadonlySet<string> = new Set(['decimal', 'datetime', 'duration', 'ip', 'let', 'in', 'where', 'formerly', 'for', 'sum', 'count', 'tp', 'previous', 'since', 'true', 'false']);

export function condition(c: Cursor): Cond {
  let l = sinceExpr(c);
  while (c.eat('&&')) l = { c: 'and', l, r: sinceExpr(c) };
  return l;
}
function negated(c: Cursor): Cond {
  // A run of `!` is read by a loop: the tree it builds is measured once the block is whole.
  let n = 0;
  while (c.eat('!')) n++;
  let e = atom(c);
  for (; n > 0; n--) e = { c: 'not', e };
  return e;
}
/**
 * Bound the nesting of the temporal text that starts at the cursor (a block or a `def temporal` body, just
 * after its `{`) before anything recurses into it. The text is what the reference hands its temporal parser:
 * everything up to the brace that closes the block.
 */
function temporalNesting(c: Cursor): void {
  const from = c.i > 0 ? c.toks[c.i - 1]!.pos + 1 : 0;
  let open = 0;
  let end = c.src.length;
  for (let i = c.i; i < c.toks.length; i++) {
    const t = c.toks[i]!;
    if (t.k !== 'punct') continue;
    if (t.v === '{') open++;
    else if (t.v === '}' && open-- === 0) { end = t.pos; break; }
  }
  checkNesting(c.src.slice(from, end), TEMPORAL_KEYWORDS, from);
}
function sinceExpr(c: Cursor): Cond {
  const left = negated(c);
  if (!c.eat('since')) return left;
  const w = within(c);
  return { c: 'since', left, w, right: operand(c) };
}
function within(c: Cursor): Window {
  c.expect('within');
  if (c.peek().k === 'param') return { param: c.next().v };
  return interval(c);
}
/** A minus sign written against the digits of an interval: the reference's `integer` token takes one. */
const signedInterval = (c: Cursor): boolean => c.is('-') && c.peek(1).k === 'int' && c.peek(1).pos === c.peek().pos + 1;
function interval(c: Cursor): { seconds: number } {
  // The grammar reads any amount a signed 64-bit integer holds, and validation refuses the window where a
  // condition uses it: a negative one (`must be positive`) and one too long to count in seconds (`bad time
  // interval`). In the body of a macro nothing calls, it is never looked at, as in the reference.
  const negative = signedInterval(c);
  if (negative) c.next();
  if (c.peek().k !== 'int') c.fail('expected an interval such as 1h');
  const digits = c.next().v.replace(/^0+(?=.)/, '');
  const n = Number(digits);
  // The unit is one letter and needs no word boundary after it (`1hApp::…` is `1h`, then `App::…`):
  // split it off the identifier it was read with.
  const u = c.peek();
  if (u.k === 'ident' && u.v.length > 1 && Object.hasOwn(UNITS, u.v[0]!)) {
    c.toks.splice(c.i, 1, { k: 'ident', v: u.v[0]!, pos: u.pos }, ...lex(u.v.slice(1)).slice(0, -1).map((x) => ({ ...x, pos: x.pos + u.pos + 1 })));
  }
  const unit = c.ident();
  // A unit is one of the four letters: `constructor` and the like are names `UNITS` has only by inheritance.
  const mult = own(UNITS, unit);
  if (mult === undefined) return c.fail('bad time interval');
  // Only a count the reference's 64-bit integer cannot hold is refused here, as it refuses it
  // (`integer literal ... is out of range`).
  if (digits.length > 19 || BigInt(digits) > (negative ? 2n ** 63n : 2n ** 63n - 1n)) c.fail('bad time interval');
  // No negative window is usable, so how negative it is does not matter. A positive one too long for a JS
  // number to count in seconds stays a number that is no safe integer, which is how validation knows it.
  if (negative) return { seconds: -Math.min(n * mult, Number.MAX_SAFE_INTEGER) };
  return { seconds: n * mult };
}
function slot(c: Cursor): { name: string; sigil: Sigil } {
  const t = c.peek();
  if (t.k === 'param') { c.next(); return { name: t.v, sigil: '?' }; }
  if (t.k === 'binder') { c.next(); return { name: t.v, sigil: '$' }; }
  return { name: c.ident(), sigil: undefined };
}
function binder(c: Cursor): Binder {
  c.expect('(');
  const s = slot(c);
  c.expect(':');
  const type = [c.ident()];
  while (c.eat('::')) type.push(c.ident());
  c.expect(')');
  return { ...s, type: type.join('::') };
}

function attempt<T>(c: Cursor, f: () => T): T | null {
  const save = c.i;
  try { return f(); } catch (e) {
    if (!(e instanceof DogwoodError)) throw e;
    c.i = save;
    return null;
  }
}

const CMP = ['==', '!=', '<=', '>=', '<', '>'] as const;
function comparison(c: Cursor): Cond {
  const l = arith(c);
  const op = CMP.find((o) => c.eat(o));
  if (!op) c.fail('expected a comparison operator');
  return { c: 'cmp', op, l, r: arith(c) };
}

/**
 * Where a failure was met, as a token index, when that is not where the
 * cursor stands: an alternative that fails is rewound before its failure is
 * reported.
 */
const failedAt = new WeakMap<DogwoodError, number>();
/** The failure that read the most input: the one to report when no alternative parses. */
interface Farthest { e: DogwoodError | undefined; at: number }
/** `attempt`, keeping the failure in `far` if it got at least as far as the ones before it (the later alternative is the more specific one). */
function alternative<T>(c: Cursor, far: Farthest, f: () => T): T | null {
  const save = c.i;
  try { return f(); } catch (e) {
    if (!(e instanceof DogwoodError)) throw e;
    const at = failedAt.get(e) ?? c.i;
    if (!far.e || at >= far.at) { far.e = e; far.at = at; }
    c.i = save;
    return null;
  }
}
function noAlternative(c: Cursor, far: Farthest, what: string): never {
  if (!far.e || far.at <= c.i) c.fail(what);
  // The reference's hint, on its condition: the failure is at the token after a word `let`.
  const before = c.toks[far.at - 1];
  if (before?.k === 'ident' && before.v === 'let') {
    c.i = far.at;
    c.fail('`let` is not recognized; to bind an aggregation result, use `exists (var: Type). ((count/sum …) == var && …)`');
  }
  failedAt.set(far.e, far.at);
  throw far.e;
}
/**
 * A construct is read again when an alternative fails after it, and nested
 * ones would be read a number of times exponential in their depth: each is
 * remembered by its first token, with the number of tokens it took.
 */
type Memo<T> = WeakMap<object, { v: T; len: number } | DogwoodError>;
function remembered<T>(c: Cursor, memo: Memo<T>, f: () => T): T {
  const start = c.i;
  const key = c.peek();
  const hit = memo.get(key);
  if (hit instanceof DogwoodError) throw hit;
  if (hit) { c.i = start + hit.len; return hit.v; }
  try {
    const v = f();
    memo.set(key, { v, len: c.i - start });
    return v;
  } catch (e) {
    if (e instanceof DogwoodError) { if (!failedAt.has(e)) failedAt.set(e, c.i); memo.set(key, e); }
    throw e;
  }
}
function tpOp(c: Cursor): Cond {
  c.next(); c.next();
  const v = slot(c);
  c.expect(')');
  return { c: 'tp', v };
}
function call(c: Cursor): Cond {
  const name = c.ident();
  return { c: 'call', name, args: macroArgs(c) };
}
/**
 * A conjunct: the alternatives of the reference grammar's `conjunct`, in its
 * order (comparison, parenthesized, `formerly`/`previous`, `exists`, `tp`,
 * call, predicate or parameter). A keyword is one only where its construct
 * parses: `formerly == 1` compares a variable, `exists(1h)` calls a macro and
 * `formerly::Action::"a"::k{}` is a predicate.
 */
function atom(c: Cursor): Cond {
  const t = c.peek();
  const far: Farthest = { e: undefined, at: c.i };
  const cmp = alternative(c, far, (): Cond => {
    const l = arith(c);
    const op = CMP.find((o) => c.eat(o));
    if (op) return { c: 'cmp', op, l, r: arith(c) };
    // Not a comparison, and the same tokens are the call alternative (nothing before it in the order starts with a callable name and `(`).
    if (l.t === 'aggcall' && t.k === 'ident') return { c: 'call', name: l.name, args: l.args };
    return c.fail('expected a comparison operator');
  });
  if (cmp) return cmp;
  if (c.eat('(')) { const inner = condition(c); c.expect(')'); return inner; }
  if (t.k === 'ident') {
    let r: Cond | null = null;
    if (t.v === 'formerly') r = alternative(c, far, () => { c.next(); const w = within(c); return { c: 'formerly', w, body: operand(c) }; });
    else if (t.v === 'previous') r = alternative(c, far, () => { c.next(); const w = within(c); return { c: 'previous', w, body: operand(c) }; });
    else if (t.v === 'exists') r = alternative(c, far, () => { c.next(); const v = binder(c); c.expect('.'); return { c: 'exists', v, body: condition(c) }; });
    else if (t.v === 'tp' && c.is('(', 1)) r = alternative(c, far, () => tpOp(c));
    if (r) return r;
    if (c.is('(', 1) && !RESERVED_CALL_NAMES.has(t.v)) r = alternative(c, far, () => call(c));
    if (r) return r;
    if (lookRef(c) === 'predicate') return refinements(c, predicate(c));
  }
  if (t.k === 'param') { c.next(); return refinements(c, { c: 'sigil', name: t.v }); }
  return noAlternative(c, far, 'expected a temporal condition');
}
/**
 * What `formerly`, `previous` and `since` apply to: the reference grammar's
 * `atom` (parenthesized condition, `tp`, call, predicate or parameter,
 * comparison, in that order). Another temporal operator, an `exists` or a
 * negation must be parenthesized.
 */
function operand(c: Cursor): Cond {
  const t = c.peek();
  const far: Farthest = { e: undefined, at: c.i };
  let r: Cond | null = null;
  if (c.is('(')) r = alternative(c, far, () => { c.next(); const inner = condition(c); c.expect(')'); return inner; });
  else if (t.k === 'ident' && t.v === 'tp' && c.is('(', 1)) r = alternative(c, far, () => tpOp(c));
  else if (t.k === 'ident' && c.is('(', 1) && !RESERVED_CALL_NAMES.has(t.v)) r = alternative(c, far, () => call(c));
  if (r) return r;
  if (t.k === 'ident' && lookRef(c) === 'predicate') return refinements(c, predicate(c));
  if (t.k === 'param') { c.next(); return refinements(c, { c: 'sigil', name: t.v }); }
  return alternative(c, far, () => comparison(c)) ?? noAlternative(c, far, 'expected a temporal condition');
}
function refinements(c: Cursor, base: Cond): Cond {
  while (c.is('{')) base = { c: 'refine', base, args: namedArgs(c) };
  return base;
}
function predicate(c: Cursor): Cond {
  const ref = entityRef(c);
  c.expect('::');
  const kind = c.ident();
  return { c: 'pred', ns: ref.type, action: ref.id, kind, args: namedArgs(c) };
}
function namedArgs(c: Cursor): NamedArg[] {
  const out: NamedArg[] = [];
  c.expect('{');
  while (!c.eat('}')) {
    const path = [c.ident()];
    while (c.eat('.')) path.push(c.ident());
    c.expect(':');
    out.push({ path, value: term(c) });
    // No trailing comma, here or in the two lists below.
    if (!c.is('}')) { c.expect(','); if (c.is('}')) c.fail('expected a name'); }
  }
  return out;
}
const argsMemo: Memo<MacroArg[]> = new WeakMap();
const termMemo: Memo<Term> = new WeakMap();
function macroArgs(c: Cursor): MacroArg[] {
  return remembered(c, argsMemo, () => macroArgsOnce(c));
}
function macroArgsOnce(c: Cursor): MacroArg[] {
  const out: MacroArg[] = [];
  c.expect('(');
  const ends = () => c.is(',') || c.is(')');
  while (!c.eat(')')) {
    const int = signedInterval(c) ? 1 : 0;
    if (c.peek(int).k === 'int' && c.peek(int + 1).k === 'ident' && own(UNITS, c.peek(int + 1).v) !== undefined) out.push({ window: interval(c), cond: undefined, term: undefined });
    else {
      const far: Farthest = { e: undefined, at: c.i };
      const cond = alternative(c, far, () => { const x = condition(c); if (!ends()) c.fail(`expected ',' or ')'`); return x; });
      // `?x` is ambiguous until expansion: keep it as both.
      if (cond?.c === 'sigil') out.push({ cond, term: { t: 'param', name: cond.name }, window: { param: cond.name } });
      else if (cond?.c === 'call') out.push({ window: undefined, cond, term: { t: 'aggcall', name: cond.name, args: cond.args } });
      else if (cond) out.push({ window: undefined, cond, term: undefined });
      else out.push({ window: undefined, cond: undefined, term: alternative(c, far, () => { const x = term(c); if (!ends()) c.fail(`expected ',' or ')'`); return x; }) ?? noAlternative(c, far, 'expected a term') });
    }
    if (!c.is(')')) { c.expect(','); if (c.is(')')) c.fail('expected an argument'); }
  }
  return out;
}

function arith(c: Cursor): Term {
  let l = arithMul(c);
  while (c.is('+') || c.is('-')) { const op = c.next().v as '+' | '-'; l = { t: 'arith', op, l, r: arithMul(c) }; }
  return l;
}
function arithMul(c: Cursor): Term {
  let l = term(c);
  while (c.eat('*')) l = { t: 'arith', op: '*', l, r: term(c) };
  return l;
}
function forBinders(c: Cursor): Binder[] {
  c.expect('for');
  const out = [binder(c)];
  while (c.eat(',')) out.push(binder(c));
  c.expect('.');
  c.expect('where');
  return out;
}
export function term(c: Cursor): Term {
  const t = c.peek();
  // Only a term with terms or conditions inside it is worth remembering.
  if (t.k === 'punct' ? t.v === '(' || t.v === '[' : t.k === 'ident' && (t.v === 'count' || t.v === 'sum')) return remembered(c, termMemo, () => termOnce(c));
  return termOnce(c);
}
function termOnce(c: Cursor): Term {
  const t = c.peek();
  if (t.k === 'int') return { t: 'lit', v: long(intLit(c, false)) };
  if (t.k === 'string') return { t: 'lit', v: str(c) };
  if (t.k === 'param') { c.next(); return { t: 'param', name: t.v }; }
  if (t.k === 'binder') { c.next(); return { t: 'binderref', name: t.v }; }
  if (c.is('-')) {
    // The sign is part of the integer: nothing, not even a comment, separates it from the digits.
    if (c.peek(1).k !== 'int' || c.peek(1).pos !== t.pos + 1) c.fail('expected a term');
    c.next();
    return { t: 'lit', v: long(intLit(c, true)) };
  }
  if (c.eat('*')) return { t: 'wild' };
  if (c.eat('(')) { const inner = arith(c); c.expect(')'); return inner; }
  if (c.eat('[')) {
    const items: Term[] = [];
    while (!c.eat(']')) { items.push(term(c)); if (!c.is(']')) { c.expect(','); if (c.is(']')) c.fail('expected a term'); } }
    return { t: 'array', items };
  }
  if (t.k !== 'ident') c.fail('expected a term');
  // The grammar's order: an entity literal first, whatever its first name is (a namespace may be called `principal`).
  if (lookRef(c) === 'entity') { const r = entityRef(c); return { t: 'lit', v: entity(r.type, r.id) }; }
  // A name followed by `(` calls a macro, whatever the name, unless it is reserved: then it is a built-in form below, or a variable.
  if (c.is('(', 1) && !RESERVED_CALL_NAMES.has(t.v)) { const name = c.ident(); return { t: 'aggcall', name, args: macroArgs(c) }; }
  if (t.v === '_') { c.next(); return { t: 'wild' }; }
  if (t.v === 'true' || t.v === 'false') { c.next(); return { t: 'lit', v: t.v === 'true' }; }
  if (t.v === 'count' && c.is('for', 1)) {
    c.next();
    const f = forBinders(c);
    return { t: 'count', for: f, body: condition(c) };
  }
  if (t.v === 'sum' && c.is('for', 2)) {
    c.next();
    const v = slot(c);
    const f = forBinders(c);
    return { t: 'sum', v, for: f, body: condition(c) };
  }
  if (t.v === 'decimal' && c.is('(', 1)) {
    c.next(); c.next();
    const v = extension('decimal', str(c));
    c.expect(')');
    return { t: 'lit', v };
  }
  if (t.v === 'context' && c.is('.', 1)) {
    c.next();
    const path: string[] = [];
    while (c.eat('.')) path.push(c.ident());
    return { t: 'context', path };
  }
  if (t.v === 'principal' || t.v === 'resource') {
    c.next();
    const path: string[] = [];
    while (c.eat('.')) path.push(c.ident());
    return { t: 'scope', root: t.v, path };
  }
  return { t: 'var', name: c.ident() };
}

// ---------------------------------------------------------------- policies

interface Scope { principal: EntityScope | undefined; action: ActionScope | undefined; resource: EntityScope | undefined }
const SCOPE_OPS = ['<=', '>=', '!=', '==', '<', '>', 'in', '='];
/** A scope error, at the offset of the scope variable it is about. */
function scopeError(message: string, at: number): never { throw new DogwoodError(`${message} at offset ${at}`); }

/**
 * The operand of a scope `==` or `in` is an expression that must be one entity reference (parentheses do not count).
 * A template slot parses, as in the reference, and is refused once the whole file has parsed: the error goes to `late`.
 */
function scopeEntity(e: Expr, variable: 'principal' | 'action' | 'resource', at: number, late: DogwoodError[]): { type: string; id: string } {
  if (e.t === 'lit' && typeof e.v === 'object' && e.v.k === 'entity') return { type: e.v.type, id: e.v.id };
  if (variable === 'action') scopeError('action scope expects an action reference (`Ns::Action::"id"`)', at);
  if (e.t === 'slot' && (e.name === 'principal' || e.name === 'resource')) {
    // Of two slots in one scope the reference names the resource one.
    const e = new DogwoodError(`policy is not static (contains a template slot): found slot \`?${variable}\` where slots are not allowed at offset ${at}`);
    if (variable === 'resource') late.unshift(e); else late.push(e);
    return { type: '', id: '' };
  }
  if (e.t === 'slot') scopeError(`\`?${e.name}\` is not a recognized template slot; did you mean \`?${variable}\`?`, at);
  return scopeError('expected an entity reference (`Ns::Type::"id"`)', at);
}
/**
 * One element of the scope, checked in the reference's order: its form
 * (`is Type`, then one operator and an operand), then its name, then the
 * operand. A variable may be written once; one that is not written is
 * unconstrained.
 */
function scopeVariable(c: Cursor, scope: Scope, late: DogwoodError[]): void {
  const at = c.peek().pos;
  const name = c.ident();
  if (c.is(':')) c.fail('the `principal : Type` scope form is not supported; use `principal is Type`');
  let is: string | undefined;
  if (c.eat('is')) {
    const parts = [c.ident()];
    while (c.eat('::')) parts.push(c.ident());
    is = parts.join('::');
  }
  const op = SCOPE_OPS.find((o) => c.is(o));
  let operand: Expr | undefined;
  if (op) { c.next(); operand = expr(c); checkTreeDepth(operand, 'expr'); }
  if (is !== undefined && op && op !== 'in') scopeError(`\`is Type ${op} ...\` is not valid; only \`is Type in ...\` is allowed`, at);
  if (op === '=') scopeError('`=` is not a valid operator in this scope; did you mean `==`?', at);
  if (op && op !== '==' && op !== 'in') scopeError(`scope only allows \`==\` or \`in\`, found \`${op}\``, at);
  if (name !== 'principal' && name !== 'action' && name !== 'resource') {
    return scopeError(scope.principal && scope.action && scope.resource
      ? `this policy has an extra element in the scope: \`${name}\``
      : `unexpected scope variable \`${name}\`; expected \`principal\`, \`action\`, or \`resource\``, at);
  }
  if (scope[name]) scopeError(`duplicate \`${name}\` in scope`, at);
  if (name === 'action') {
    if (is !== undefined) scopeError('`action is Type` is not valid in the action scope', at);
    if (!operand) scope.action = { op: 'any' };
    else if (op === '==') scope.action = { op: '==', targets: [scopeEntity(operand, name, at, late)] };
    else scope.action = { op: 'in', targets: (operand.t === 'set' ? operand.items : [operand]).map((e) => scopeEntity(e, name, at, late)) };
    return;
  }
  scope[name] = operand
    ? { is, op: op === '==' ? '==' : 'in', target: scopeEntity(operand, name, at, late) }
    : { is, op: undefined, target: undefined };
}
/** The scope of a variable the policy does not constrain. */
const anyEntity = (): EntityScope => ({ is: undefined, op: undefined, target: undefined });
function policy(c: Cursor, late: DogwoodError[]): Policy {
  const annotations: Record<string, string> = {};
  while (c.peek().k === 'annot' || c.is('@')) {
    // White space and comments may stand between `@` and the name.
    const name = c.peek().k === 'annot' ? c.next().v : (c.next(), c.ident());
    let value = '';
    if (c.eat('(')) { value = str(c); c.expect(')'); }
    annotations[name] = value;
  }
  const effect = c.ident();
  if (effect !== 'permit' && effect !== 'forbid') c.fail(`expected 'permit' or 'forbid'`);
  c.expect('(');
  // Any of the three variables, in any order, separated by commas, with one optional trailing comma.
  const scope: Scope = { principal: undefined, action: undefined, resource: undefined };
  const slots: DogwoodError[] = [];
  if (!c.is(')') && !c.is(',')) {
    scopeVariable(c, scope, slots);
    while (c.is(',') && !c.is(')', 1)) { c.next(); scopeVariable(c, scope, slots); }
  }
  c.eat(','); c.expect(')');
  if (slots.length) late.push(slots[0]!);
  const principal = scope.principal ?? anyEntity();
  const action: ActionScope = scope.action ?? { op: 'any' };
  const resource = scope.resource ?? anyEntity();
  const conditions: Policy['conditions'] = [];
  while (!c.eat(';')) {
    const kw = c.ident();
    if (kw !== 'when' && kw !== 'unless') c.fail(`expected 'when', 'unless' or ';'`);
    let e: Expr;
    if (c.is('temporal')) e = primary(c);
    else {
      c.eat('guardrails');
      c.expect('{');
      e = expr(c);
      c.expect('}');
    }
    checkTreeDepth(e, 'expr');
    conditions.push({ unless: kw === 'unless', expr: e });
  }
  return { annotations, effect, principal, action, resource, conditions };
}
function macro(c: Cursor): Macro {
  c.expect('def');
  const dialect = c.ident();
  if (dialect !== 'cedar' && dialect !== 'temporal') c.fail(`expected 'cedar' or 'temporal'`);
  const name = c.ident();
  const params: string[] = [];
  c.expect('(');
  while (!c.eat(')')) {
    if (c.peek().k !== 'param') c.fail('expected a ?parameter');
    params.push(c.next().v);
    // No trailing comma in a parameter list.
    if (!c.is(')')) { c.expect(','); if (c.peek().k !== 'param') c.fail('expected a ?parameter'); }
  }
  c.expect('{');
  const m: Macro = { dialect, name, params, cond: undefined, expr: undefined };
  if (dialect === 'temporal') {
    // As the reference reads a body: a value when all of it is arithmetic over at least one aggregation
    // (a macro call is one), else a condition; a value with no aggregation that is no condition either is refused.
    temporalNesting(c);
    const start = c.i;
    const value = attempt(c, () => { const x = arith(c); if (!c.is('}')) c.fail('}'); return x; });
    if (value) checkTreeDepth(value, 'term', 'temporal expression');
    const aggregates = (x: Term): boolean => x.t === 'count' || x.t === 'sum' || x.t === 'aggcall' || (x.t === 'arith' && (aggregates(x.l) || aggregates(x.r)));
    if (value && aggregates(value)) m.expr = { t: 'temporal', cond: { c: 'cmp', op: '==', l: value, r: { t: 'wild' } } };
    else if (value) {
      c.i = start;
      m.cond = attempt(c, () => { const x = condition(c); if (!c.is('}')) c.fail('}'); return x; }) ?? undefined;
      if (!m.cond) c.fail('a `def temporal` body must be a temporal condition, an aggregation, or arithmetic over aggregations (a value body needs at least one `count`/`sum`)');
    } else m.cond = condition(c);
    if (m.cond) checkTreeDepth(m.cond, 'cond', 'temporal expression');
  }
  if (dialect === 'cedar') { m.expr = expr(c); checkTreeDepth(m.expr, 'expr'); }
  c.expect('}');
  c.expect(';');
  return m;
}

export function parse(source: string): PolicyFile {
  // Before anything recurses: brackets and `if`s open at once, as the reference scans its source.
  checkNesting(source, POLICY_KEYWORDS);
  const c = new Cursor(lex(source), source);
  const out: PolicyFile = { macros: [], policies: [] };
  // Refusals the reference makes after parsing (a template slot in a scope): the first is thrown once the file has parsed.
  const late: DogwoodError[] = [];
  while (c.peek().k !== 'eof') {
    if (c.is('def')) out.macros.push(macro(c));
    else out.policies.push(policy(c, late));
  }
  if (late.length) throw late[0]!;
  return out;
}
