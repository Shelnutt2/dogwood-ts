import { Cursor, DogwoodError, lex } from './lexer.ts';
import type { ActionScope, Binder, Cond, EntityScope, Expr, Macro, MacroArg, NamedArg, Policy, PolicyFile, Term, Window } from './ast.ts';
import { entity, extension, likeMatcher, long } from './values.ts';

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
  if (c.peek().stars) c.fail('`\\*` is only a valid escape in a `like` pattern');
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
  if (c.eat('if')) {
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
    const path = [c.ident()];
    while (c.eat('.')) path.push(c.ident());
    return { t: 'has', e: l, path };
  }
  if (c.eat('like')) {
    if (c.peek().k !== 'string') c.fail('expected a pattern');
    const p = c.next();
    return { t: 'like', e: l, matches: likeMatcher(p.v, p.stars ?? []), pattern: p.v, stars: p.stars ?? [] };
  }
  if (c.eat('is')) {
    const parts = [c.ident()];
    while (c.eat('::')) parts.push(c.ident());
    const node: Expr = { t: 'is', e: l, type: parts.join('::') };
    if (c.eat('in')) node.in = add(c);
    return node;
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
  if (c.eat('!')) return { t: 'not', e: unary(c) };
  if (c.eat('-')) {
    if (c.peek().k === 'int') return member(c, { t: 'lit', v: long(intLit(c, true)) });
    return { t: 'neg', e: unary(c) };
  }
  return member(c, primary(c));
}
function args(c: Cursor): Expr[] {
  const out: Expr[] = [];
  c.expect('(');
  while (!c.eat(')')) { out.push(expr(c)); if (!c.is(')')) c.expect(','); }
  return out;
}
function member(c: Cursor, e: Expr): Expr {
  for (;;) {
    if (c.eat('.')) {
      const name = c.ident();
      e = c.is('(') ? { t: 'method', e, name, args: args(c) } : { t: 'attr', e, name };
    } else if (c.eat('[')) {
      e = { t: 'attr', e, name: str(c) };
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
    while (!c.eat(']')) { items.push(expr(c)); if (!c.is(']')) c.expect(','); }
    return { t: 'set', items };
  }
  if (c.eat('{')) {
    const fields: [string, Expr][] = [];
    while (!c.eat('}')) {
      const k = c.peek().k === 'string' ? str(c) : c.ident();
      c.expect(':');
      if (fields.some(([n]) => n === k)) c.fail(`duplicate record key ${k}`);
      fields.push([k, expr(c)]);
      if (!c.is('}')) c.expect(',');
    }
    return { t: 'record', fields };
  }
  if (t.k !== 'ident') c.fail('expected an expression');
  if (t.v === 'temporal' && c.is('{', 1)) {
    c.next(); c.expect('{');
    const body = condition(c);
    c.expect('}');
    return { t: 'temporal', cond: body };
  }
  if (t.v === 'true' || t.v === 'false') { c.next(); return { t: 'lit', v: t.v === 'true' }; }
  if (t.v === 'principal' || t.v === 'action' || t.v === 'resource' || t.v === 'context') {
    c.next();
    return { t: 'var', name: t.v };
  }
  if (lookRef(c)) { const r = entityRef(c); return { t: 'lit', v: entity(r.type, r.id) }; }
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

export function condition(c: Cursor): Cond {
  let l = sinceExpr(c);
  while (c.eat('&&')) l = { c: 'and', l, r: sinceExpr(c) };
  return l;
}
function negated(c: Cursor): Cond {
  if (c.eat('!')) return { c: 'not', e: negated(c) };
  return atom(c);
}
function sinceExpr(c: Cursor): Cond {
  const left = negated(c);
  if (!c.eat('since')) return left;
  const w = within(c);
  return { c: 'since', left, w, right: atom(c) };
}
function within(c: Cursor): Window {
  c.expect('within');
  if (c.peek().k === 'param') return { param: c.next().v };
  return interval(c);
}
function interval(c: Cursor): { seconds: number } {
  if (c.peek().k !== 'int') c.fail('expected an interval such as 1h');
  const n = Number(c.next().v);
  const unit = c.ident();
  const mult = UNITS[unit];
  if (!mult || !Number.isSafeInteger(n * mult)) c.fail('bad time interval');
  return { seconds: n * mult };
}
function slot(c: Cursor): { name: string; sigil?: '?' | '$' } {
  const t = c.peek();
  if (t.k === 'param') { c.next(); return { name: t.v, sigil: '?' }; }
  if (t.k === 'binder') { c.next(); return { name: t.v, sigil: '$' }; }
  return { name: c.ident() };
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

function atom(c: Cursor): Cond {
  const t = c.peek();
  if (t.k === 'ident') {
    if (c.eat('formerly')) { const w = within(c); return { c: 'formerly', w, body: atom(c) }; }
    if (c.eat('previous')) { const w = within(c); return { c: 'previous', w, body: atom(c) }; }
    if (c.eat('exists')) {
      const v = binder(c);
      c.expect('.');
      return { c: 'exists', v, body: condition(c) };
    }
    if (c.is('tp') && c.is('(', 1)) {
      c.next(); c.next();
      const v = slot(c);
      c.expect(')');
      return { c: 'tp', v };
    }
    if (lookRef(c) === 'predicate') return refinements(c, predicate(c));
  }
  const cmp = attempt(c, () => comparison(c));
  if (cmp) return cmp;
  if (c.eat('(')) { const inner = condition(c); c.expect(')'); return inner; }
  if (t.k === 'param') { c.next(); return refinements(c, { c: 'sigil', name: t.v }); }
  if (t.k === 'ident' && c.is('(', 1)) { const name = c.ident(); return { c: 'call', name, args: macroArgs(c) }; }
  return c.fail('expected a temporal condition');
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
    if (!c.is('}')) c.expect(',');
  }
  return out;
}
function macroArgs(c: Cursor): MacroArg[] {
  const out: MacroArg[] = [];
  c.expect('(');
  const ends = () => c.is(',') || c.is(')');
  while (!c.eat(')')) {
    if (c.peek().k === 'int' && c.peek(1).k === 'ident' && c.peek(1).v in UNITS) out.push({ window: interval(c) });
    else {
      const cond = attempt(c, () => { const x = condition(c); if (!ends()) c.fail('not a condition'); return x; });
      // `?x` is ambiguous until expansion: keep it as both.
      if (cond?.c === 'sigil') out.push({ cond, term: { t: 'param', name: cond.name }, window: { param: cond.name } });
      else if (cond?.c === 'call') out.push({ cond, term: { t: 'aggcall', name: cond.name, args: cond.args } });
      else out.push(cond ? { cond } : { term: term(c) });
    }
    if (!c.is(')')) c.expect(',');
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
  if (t.k === 'int') return { t: 'lit', v: long(intLit(c, false)) };
  if (t.k === 'string') return { t: 'lit', v: str(c) };
  if (t.k === 'param') { c.next(); return { t: 'param', name: t.v }; }
  if (t.k === 'binder') { c.next(); return { t: 'binderref', name: t.v }; }
  if (c.eat('-')) {
    if (c.peek().k !== 'int') c.fail('expected an integer');
    return { t: 'lit', v: long(intLit(c, true)) };
  }
  if (c.eat('*')) return { t: 'wild' };
  if (c.eat('(')) { const inner = arith(c); c.expect(')'); return inner; }
  if (c.eat('[')) {
    const items: Term[] = [];
    while (!c.eat(']')) { items.push(term(c)); if (!c.is(']')) c.expect(','); }
    return { t: 'array', items };
  }
  if (t.k !== 'ident') c.fail('expected a term');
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
  if (lookRef(c) === 'entity') { const r = entityRef(c); return { t: 'lit', v: entity(r.type, r.id) }; }
  if (c.is('(', 1)) { const name = c.ident(); return { t: 'aggcall', name, args: macroArgs(c) }; }
  return { t: 'var', name: c.ident() };
}

// ---------------------------------------------------------------- policies

function entityScope(c: Cursor, variable: string): EntityScope {
  c.expect(variable);
  const s: EntityScope = {};
  if (c.eat('is')) {
    const parts = [c.ident()];
    while (c.eat('::')) parts.push(c.ident());
    s.is = parts.join('::');
  }
  if (c.eat('==')) { s.op = '=='; s.target = entityRef(c); }
  else if (c.eat('in')) { s.op = 'in'; s.target = entityRef(c); }
  if (s.is && s.op === '==') c.fail("'is' cannot be combined with '=='");
  return s;
}
function actionScope(c: Cursor): ActionScope {
  c.expect('action');
  if (c.eat('==')) return { op: '==', targets: [entityRef(c)] };
  if (!c.eat('in')) return { op: 'any' };
  if (!c.eat('[')) return { op: 'in', targets: [entityRef(c)] };
  const targets: { type: string; id: string }[] = [];
  while (!c.eat(']')) { targets.push(entityRef(c)); if (!c.is(']')) c.expect(','); }
  return { op: 'in', targets };
}
function policy(c: Cursor): Policy {
  const annotations: Record<string, string> = {};
  while (c.peek().k === 'annot') {
    const name = c.next().v;
    let value = '';
    if (c.eat('(')) { value = str(c); c.expect(')'); }
    annotations[name] = value;
  }
  const effect = c.ident();
  if (effect !== 'permit' && effect !== 'forbid') c.fail(`expected 'permit' or 'forbid'`);
  c.expect('(');
  const principal = entityScope(c, 'principal'); c.expect(',');
  const action = actionScope(c); c.expect(',');
  const resource = entityScope(c, 'resource'); c.eat(','); c.expect(')');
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
    if (!c.is(')')) c.expect(',');
  }
  c.expect('{');
  const m: Macro = { dialect, name, params };
  if (dialect === 'temporal') m.cond = attempt(c, () => { const x = condition(c); if (!c.is('}')) c.fail('}'); return x; }) ?? undefined;
  // A temporal macro may expand to a bare aggregate term rather than a condition.
  if (dialect === 'temporal' && !m.cond) m.expr = { t: 'temporal', cond: { c: 'cmp', op: '==', l: term(c), r: { t: 'wild' } } };
  if (dialect === 'cedar') m.expr = expr(c);
  c.expect('}');
  c.expect(';');
  return m;
}

export function parse(source: string): PolicyFile {
  const c = new Cursor(lex(source));
  const out: PolicyFile = { macros: [], policies: [] };
  while (c.peek().k !== 'eof') {
    if (c.is('def')) out.macros.push(macro(c));
    else out.policies.push(policy(c));
  }
  return out;
}
