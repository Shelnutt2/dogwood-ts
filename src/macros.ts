/**
 * Macros: checking the definitions, merging a macro library, and expanding
 * every call in a policy file. A port of the reference's macro pass
 * (`dogwood-language/src/macros/mod.rs`) and of its library merge
 * (`api.rs`, `merge_macro_library`), in the same order of checks.
 */
import { DogwoodError } from './lexer.ts';
import { MAX_NODES, conditionSize, exprSize, termSize } from './node-size.ts';
import { checkTreeDepth } from './limits.ts';
import { RESERVED_CALL_NAMES, parse } from './parser.ts';
import type { Binder, Cond, Expr, Macro, MacroArg, NamedArg, Policy, PolicyFile, Sigil, Term, Window } from './ast.ts';
import { hasOwn } from './own.ts';

/** `?principal` and `?resource` are Cedar template slots, never macro parameters, in a Cedar expression. */
const TEMPLATE_SLOTS: readonly string[] = ['principal', 'resource'];

/** What Rust's `str::trim` removes: a library of nothing else is no library. */
const ONLY_WHITE_SPACE = /^[\t-\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$/;

type Body = { k: 'cedar'; expr: Expr } | { k: 'condition'; cond: Cond } | { k: 'value'; term: Term };
type Slot = { name: string; sigil: Sigil };
/** A call-site argument after its own calls are expanded. */
type Arg = { k: 'cond'; cond: Cond } | { k: 'term'; term: Term } | { k: 'window'; w: Window };

/**
 * How deep the walks below may recurse. They follow the nesting of the text
 * and of the expanded conditions, and the reference loads nothing nested
 * deeper than 32, so no policy set it accepts comes near this; a deeper one
 * is refused here instead of overflowing the call stack.
 */
const MAX_WALK_DEPTH = 192;
let walkDepth = 0;
function guarded<A extends unknown[], R>(walk: (...args: A) => R): (...args: A) => R {
  return (...args) => {
    if (walkDepth >= MAX_WALK_DEPTH) throw new DogwoodError(`a condition is nested more than ${MAX_WALK_DEPTH} levels deep`);
    walkDepth++;
    try { return walk(...args); } finally { walkDepth--; }
  };
}

/** The body of a definition. The parser keeps a value body (an aggregation) as the left side of a comparison. */
function bodyOf(m: Macro): Body {
  if (m.dialect === 'cedar' && m.expr) return { k: 'cedar', expr: m.expr };
  if (m.cond) return { k: 'condition', cond: m.cond };
  if (m.expr?.t === 'temporal' && m.expr.cond.c === 'cmp') return { k: 'value', term: m.expr.cond.l };
  throw new DogwoodError(`macro \`${m.name}\` has no body`);
}

/** Code-point order, the order of the reference's sorted maps. */
function byCodePoint(a: string, b: string): number {
  const x = Array.from(a), y = Array.from(b);
  for (let i = 0; i < x.length && i < y.length; i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d) return d;
  }
  return x.length - y.length;
}

/** The node budget of one policy set, under the name the rest of the package knows it by. */
export const MAX_EXPANSION_NODES = MAX_NODES;

/**
 * Check a set of definitions on its own (`check_defs`): no reserved name
 * (the built-ins and keywords a temporal block never reads as a call), no
 * name defined twice (one namespace for both dialects), and every body
 * well-formed, whether anything calls it or not. Returns the definitions by name.
 */
export function checkMacros(defs: Macro[]): Map<string, Macro> {
  const byName = new Map<string, Macro>();
  for (const m of defs) {
    if (RESERVED_CALL_NAMES.has(m.name)) throw new DogwoodError(`macro name \`${m.name}\` is reserved (built-in or keyword); pick a different name`);
    if (byName.has(m.name)) throw new DogwoodError(`duplicate macro definition \`${m.name}\``);
    byName.set(m.name, m);
  }
  for (const m of defs) checkDef(m);
  return byName;
}

/** One body: every `?p` is a declared parameter, no call to another macro, and (temporal) no plain identifier. */
function checkDef(m: Macro): void {
  const declared = new Set(m.params);
  const where = `in \`def ${m.dialect}\` body: `;
  const param = (name: string) => {
    if (declared.has(name)) return;
    const list = [...declared].sort(byCodePoint).map((p) => `?${p}`).join(', ');
    throw new DogwoodError(`${where}\`?${name}\` does not name a declared parameter (declared: ${list})`);
  };
  const nested = (): never => { throw new DogwoodError(`${where}macro-in-macro is not supported`); };
  const plain = (name: string): never => {
    throw new DogwoodError(`${where}plain identifier \`${name}\` is not allowed, because expansion does not rename it and it can capture or bind a call-site variable; write \`$${name}\` for a variable the macro binds itself, or declare a \`?${name}\` parameter for a variable the caller names`);
  };

  const cedar = guarded((e: Expr): void => {
    switch (e.t) {
      case 'lit':
      case 'var': return;
      case 'slot': if (!TEMPLATE_SLOTS.includes(e.name)) param(e.name); return;
      case 'temporal':
        throw new DogwoodError(`${where}a \`temporal { … }\` block is not allowed inside a cedar macro (cedar macro bodies must be pure cedar expressions; lift the block to the call site instead)`);
      case 'call':
      case 'pcall': throw new DogwoodError(`${where}macro-in-macro is not supported (call to \`${e.name}\` inside a macro body)`);
      case 'provider': throw new DogwoodError(`${where}macro-in-macro is not supported (call to \`${e.call.name}\` inside a macro body)`);
      default: visitExpr(e, cedar);
    }
  });
  function slot(s: Slot): void {
    if (s.sigil === '?') param(s.name);
    else if (!s.sigil) plain(s.name);
  }
  function window(w: Window): void {
    if (hasOwn(w, 'param')) param(w.param);
  }
  const cond = guarded((c: Cond): void => {
    switch (c.c) {
      case 'and': cond(c.l); cond(c.r); return;
      case 'not': cond(c.e); return;
      case 'formerly':
      case 'previous': window(c.w); cond(c.body); return;
      case 'since': window(c.w); cond(c.left); cond(c.right); return;
      case 'pred': for (const a of c.args) term(a.value); return;
      case 'cmp': term(c.l); term(c.r); return;
      case 'tp': slot(c.v); return;
      case 'exists': slot(c.v); cond(c.body); return;
      case 'sigil': param(c.name); return;
      case 'refine': cond(c.base); for (const a of c.args) term(a.value); return;
      case 'call': return nested();
    }
  });
  function aggregate(t: Extract<Term, { t: 'count' | 'sum' | 'aggcall' }>): void {
    if (t.t === 'aggcall') return nested();
    if (t.t === 'sum') slot(t.v);
    for (const b of t.for) slot(b);
    cond(t.body);
  }
  const term = guarded((t: Term): void => {
    switch (t.t) {
      case 'param': param(t.name); return;
      case 'array': for (const x of t.items) term(x); return;
      case 'count':
      case 'sum':
      case 'aggcall': aggregate(t); return;
      case 'arith': term(t.l); term(t.r); return;
      case 'var': return plain(t.name);
      default: return;
    }
  });
  const value = guarded((t: Term): void => {
    if (t.t === 'arith') { value(t.l); value(t.r); } else term(t);
  });

  const body = bodyOf(m);
  if (body.k === 'cedar') cedar(body.expr);
  else if (body.k === 'condition') cond(body.cond);
  else value(body.term);
}

/** The sub-expressions of `e`, in the order the reference walks them (a record by key). */
function children(e: Expr): Expr[] {
  switch (e.t) {
    case 'or':
    case 'and':
    case 'bin': return [e.l, e.r];
    case 'not':
    case 'neg':
    case 'attr':
    case 'has':
    case 'like': return [e.e];
    case 'is': return e.in ? [e.e, e.in] : [e.e];
    case 'if': return [e.c, e.a, e.b];
    case 'set': return e.items;
    case 'record': return [...e.fields].sort(([a], [b]) => byCodePoint(a, b)).map(([, v]) => v);
    case 'method': return [e.e, ...e.args];
    case 'call':
    case 'ext':
    case 'pcall': return e.args;
    default: return [];
  }
}
function visitExpr(e: Expr, f: (x: Expr) => void): void {
  for (const x of children(e)) f(x);
}
/** `e` with each sub-expression replaced by `f` of it, called in the order of `children`. */
function mapExpr(e: Expr, f: (x: Expr) => Expr): Expr {
  switch (e.t) {
    case 'or':
    case 'and': { const l = f(e.l); return { t: e.t, l, r: f(e.r) }; }
    case 'bin': { const l = f(e.l); return { ...e, l, r: f(e.r) }; }
    case 'not':
    case 'neg': return { t: e.t, e: f(e.e) };
    case 'attr':
    case 'has':
    case 'like': return { ...e, e: f(e.e) };
    case 'is': { const x = f(e.e); return { ...e, e: x, in: e.in && f(e.in) }; }
    case 'if': { const c = f(e.c); const a = f(e.a); return { t: 'if', c, a, b: f(e.b) }; }
    case 'set': return { t: 'set', items: e.items.map(f) };
    case 'record': {
      const byKey = e.fields.map((_, i) => i).sort((a, b) => byCodePoint(e.fields[a]![0], e.fields[b]![0]));
      const values: Expr[] = [];
      for (const i of byKey) values[i] = f(e.fields[i]![1]);
      return { t: 'record', fields: e.fields.map(([k], i) => [k, values[i]!]) };
    }
    case 'method': { const x = f(e.e); return { ...e, e: x, args: e.args.map(f) }; }
    case 'call':
    case 'ext':
    case 'pcall': return { ...e, args: e.args.map(f) };
    default: return e;
  }
}

/**
 * The policies of `file` with every macro call expanded. `library` is the
 * text of the macro library in effect: its definitions are checked on their
 * own, then join the file's, except those whose name the file defines itself.
 * Also refuses a clause larger than the node budget, and a template slot left
 * in a condition.
 */
export function expandPolicies(file: PolicyFile, library: string): Policy[] {
  let defs = file.macros;
  if (!ONLY_WHITE_SPACE.test(library)) {
    const shared = parse(library).macros;
    checkMacros(shared);
    const own = new Set(file.macros.map((m) => m.name));
    defs = [...file.macros, ...shared.filter((m) => !own.has(m.name))];
  }
  const registry = checkMacros(defs);

  // One budget for the whole set: a call is charged its body, a paste its argument, before the copy is made.
  let remaining = MAX_NODES;
  const charge = (nodes: number) => {
    if (nodes > remaining) throw new DogwoodError(`macro expansion exceeds the node budget of ${MAX_NODES}`);
    remaining -= nodes;
  };
  const bodySize = (b: Body) => (b.k === 'cedar' ? exprSize(b.expr) : b.k === 'condition' ? conditionSize(b.cond) : termSize(b.term));
  const arity = (m: Macro, got: number) => {
    if (m.params.length !== got) throw new DogwoodError(`macro '${m.name}' takes ${m.params.length} arguments, got ${got}`);
  };
  let fresh = 0;
  let templateSlot = false;

  // ---- Cedar

  const expandExpr: (e: Expr) => Expr = guarded((e) => {
    switch (e.t) {
      case 'slot':
        // The reference: "stray macro parameter reference `?x` outside a macro body".
        if (!TEMPLATE_SLOTS.includes(e.name)) throw new DogwoodError(`unbound slot ?${e.name}`);
        templateSlot = true;
        return e;
      case 'temporal': return { t: 'temporal', cond: expandBlock(e.cond) };
      case 'call': {
        const args = e.args.map(expandExpr);
        const m = registry.get(e.name);
        // The reference: "unknown function or macro `f` (not a Cedar built-in and not a declared macro)".
        if (!m) throw new DogwoodError(`unknown cedar macro '${e.name}'`);
        const body = bodyOf(m);
        if (body.k !== 'cedar') throw new DogwoodError(`macro \`${e.name}\` is a temporal macro and cannot be called in a cedar expression position`);
        arity(m, args.length);
        charge(bodySize(body));
        const given = new Map(m.params.map((p, i) => [p, { arg: args[i]!, nodes: exprSize(args[i]!) }]));
        const paste: (x: Expr) => Expr = guarded((x) => {
          if (x.t !== 'slot') return mapExpr(x, paste);
          if (TEMPLATE_SLOTS.includes(x.name)) { templateSlot = true; return x; }
          const a = given.get(x.name);
          if (!a) throw new DogwoodError(`unbound macro parameter \`?${x.name}\` in macro body`);
          charge(a.nodes);
          return a.arg;
        });
        return paste(body.expr);
      }
      default: return mapExpr(e, expandExpr);
    }
  });

  // ---- Temporal, outside a macro body: every sigil is stray, every call is expanded.

  function expandBlock(c: Cond): Cond {
    const out = expandCondition(c);
    noResidue(out);
    return out;
  }
  const strayParam = (name: string): never => { throw new DogwoodError(`unbound macro parameter ?${name}`); };
  const strayBinder = (name: string, position: string): never => {
    throw new DogwoodError(`stray macro binder reference \`$${name}\` in a ${position} position outside a macro body`);
  };
  function concreteWindow(w: Window): void {
    if (hasOwn(w, 'param')) strayParam(w.param);
  }
  function concreteSlot(s: Slot): void {
    if (s.sigil === '?') strayParam(s.name);
    if (s.sigil === '$') strayBinder(s.name, 'binder');
  }
  const concreteTerm = guarded((t: Term, position: string): void => {
    switch (t.t) {
      case 'param': return strayParam(t.name);
      case 'binderref': return strayBinder(t.name, position);
      case 'array': for (const x of t.items) concreteTerm(x, position); return;
      case 'arith': concreteTerm(t.l, position); concreteTerm(t.r, position); return;
      case 'count':
      case 'sum':
      case 'aggcall':
        throw new DogwoodError('an aggregate (`sum`/`count`) may appear only as the immediate operand of a comparison, not as a predicate-argument value or nested in another term');
      default: return;
    }
  });
  function fold(base: Cond, fields: NamedArg[]): Cond {
    if (base.c !== 'pred') throw new DogwoodError('only a single predicate can be refined with { ... }');
    return { ...base, args: [...base.args, ...fields] };
  }
  const expandCondition: (c: Cond) => Cond = guarded((c) => {
    switch (c.c) {
      case 'and': { const l = expandCondition(c.l); return { c: 'and', l, r: expandCondition(c.r) }; }
      case 'not': return { c: 'not', e: expandCondition(c.e) };
      case 'formerly':
      case 'previous': concreteWindow(c.w); return { c: c.c, w: c.w, body: expandCondition(c.body) };
      case 'since': {
        concreteWindow(c.w);
        const left = expandCondition(c.left);
        return { c: 'since', left, w: c.w, right: expandCondition(c.right) };
      }
      case 'pred': for (const a of c.args) concreteTerm(a.value, 'predicate-argument'); return c;
      case 'tp': concreteSlot(c.v); return c;
      case 'cmp': { const l = expandOperand(c.l); return { c: 'cmp', op: c.op, l, r: expandOperand(c.r) }; }
      case 'exists': concreteSlot(c.v); return { c: 'exists', v: c.v, body: expandCondition(c.body) };
      case 'call': return callCondition(c.name, c.args);
      case 'sigil': return strayParam(c.name);
      // A refinement written in a policy: its fields join the predicate as they are (the residue check reads them).
      case 'refine': return fold(expandCondition(c.base), c.args);
    }
  });
  /** A comparison operand: the one place a value macro or an aggregation may stand. */
  const expandOperand: (t: Term) => Term = guarded((t) => {
    switch (t.t) {
      case 'aggcall': return callValue(t.name, t.args);
      case 'count': for (const b of t.for) concreteSlot(b); return { t: 'count', for: t.for, body: expandCondition(t.body) };
      case 'sum': concreteSlot(t.v); for (const b of t.for) concreteSlot(b); return { t: 'sum', v: t.v, for: t.for, body: expandCondition(t.body) };
      case 'arith': { const l = expandOperand(t.l); return { t: 'arith', op: t.op, l, r: expandOperand(t.r) }; }
      case 'param': return strayParam(t.name);
      case 'binderref': return strayBinder(t.name, 'comparison-operand');
      case 'array': concreteTerm(t, 'comparison-operand'); return t;
      default: return t;
    }
  });

  // ---- Temporal calls

  const kindOf = (name: string): Body['k'] | undefined => { const m = registry.get(name); return m && bodyOf(m).k; };
  function lookup(name: string): { m: Macro; body: Body } {
    const m = registry.get(name);
    // The reference: "unknown macro `f` (no declared `def temporal`)".
    if (!m) throw new DogwoodError(`unknown temporal macro '${name}'`);
    return { m, body: bodyOf(m) };
  }
  function callCondition(name: string, args: MacroArg[]): Cond {
    const { m, body } = lookup(name);
    if (body.k === 'cedar') throw new DogwoodError(`macro \`${name}\` is a cedar macro and cannot be called in a temporal condition position`);
    // The reference: "macro `f` is a value macro (…); it must appear as a comparison operand …, not as a standalone condition".
    if (body.k === 'value') throw new DogwoodError(`macro '${name}' is not a condition`);
    arity(m, args.length);
    const given = callArgs(args);
    charge(bodySize(body));
    return substitute(m, given).cond(body.cond);
  }
  function callValue(name: string, args: MacroArg[]): Term {
    const { m, body } = lookup(name);
    if (body.k === 'cedar') throw new DogwoodError(`macro \`${name}\` is a cedar macro and cannot be called in a value position`);
    // The reference: "macro `f` is a condition macro and cannot be used as a value (a comparison operand); …".
    if (body.k === 'condition') throw new DogwoodError(`macro '${name}' is not an aggregate`);
    arity(m, args.length);
    const given = callArgs(args);
    charge(bodySize(body));
    return substitute(m, given).term(body.term);
  }
  /**
   * The arguments of a call, expanded before they are pasted. The grammar
   * reads an argument as an interval, else a condition, else a term; a bare
   * call to a value macro reads as a condition and is a term.
   */
  function callArgs(args: MacroArg[]): Arg[] {
    return args.map((a): Arg => {
      if (a.cond) {
        if (a.cond.c === 'call' && kindOf(a.cond.name) === 'value') return { k: 'term', term: callValue(a.cond.name, a.cond.args) };
        return { k: 'cond', cond: expandCondition(a.cond) };
      }
      if (a.term) return { k: 'term', term: expandOperand(a.term) };
      if (a.window) return { k: 'window', w: a.window };
      throw new DogwoodError('empty macro argument');
    });
  }
  /** The body walk of one call: `?p` becomes its argument, `$t` a name of this call's own. */
  function substitute(m: Macro, args: Arg[]): { cond: (c: Cond) => Cond; term: (t: Term) => Term } {
    const given = new Map(m.params.map((p, i) => [p, args[i]!]));
    const nodes = new Map([...given].map(([p, a]) => [p, a.k === 'cond' ? conditionSize(a.cond) : a.k === 'term' ? termSize(a.term) : 0]));
    const tag = `${++fresh}`;
    const gensym = (name: string) => `$${name}#${tag}`;
    const argFor = (name: string): Arg => {
      const a = given.get(name);
      if (!a) throw new DogwoodError(`unbound macro parameter \`?${name}\` in body of \`${m.name}\``);
      return a;
    };
    const paste = (name: string) => charge(nodes.get(name) ?? 0);

    function window(w: Window): Window {
      if (!(hasOwn(w, 'param'))) return w;
      const a = argFor(w.param);
      if (a.k !== 'window') throw new DogwoodError(`?${w.param} must be a time interval`);
      return a.w;
    }
    function slot(s: Slot): Slot {
      if (s.sigil === '$') return { name: gensym(s.name), sigil: undefined };
      if (s.sigil === '?') {
        const a = argFor(s.name);
        if (a.k !== 'term' || a.term.t !== 'var') throw new DogwoodError(`?${s.name} must be a bare name`);
        return { name: a.term.name, sigil: undefined };
      }
      return { name: s.name, sigil: undefined };
    }
    const binder = (b: Binder): Binder => ({ ...slot(b), type: b.type });
    const named = (fields: NamedArg[]): NamedArg[] => fields.map((n) => ({ path: n.path, value: term(n.value) }));
    const term: (t: Term) => Term = guarded((t) => {
      switch (t.t) {
        case 'param': {
          const a = argFor(t.name);
          if (a.k !== 'term') throw new DogwoodError(`?${t.name} must be a value`);
          paste(t.name);
          return a.term;
        }
        case 'binderref': return { t: 'var', name: gensym(t.name) };
        case 'array': return { t: 'array', items: t.items.map(term) };
        case 'count': { const f = t.for.map(binder); return { t: 'count', for: f, body: cond(t.body) }; }
        case 'sum': { const v = slot(t.v); const f = t.for.map(binder); return { t: 'sum', v, for: f, body: cond(t.body) }; }
        case 'arith': { const l = term(t.l); return { t: 'arith', op: t.op, l, r: term(t.r) }; }
        case 'aggcall': throw new DogwoodError('in `def temporal` body: macro-in-macro is not supported');
        default: return t;
      }
    });
    const cond: (c: Cond) => Cond = guarded((c) => {
      switch (c.c) {
        case 'sigil': {
          const a = argFor(c.name);
          if (a.k !== 'cond') throw new DogwoodError(`?${c.name} must be a condition`);
          paste(c.name);
          return a.cond;
        }
        case 'and': { const l = cond(c.l); return { c: 'and', l, r: cond(c.r) }; }
        case 'not': return { c: 'not', e: cond(c.e) };
        case 'formerly':
        case 'previous': { const w = window(c.w); return { c: c.c, w, body: cond(c.body) }; }
        case 'since': { const w = window(c.w); const left = cond(c.left); return { c: 'since', left, w, right: cond(c.right) }; }
        case 'pred': return { ...c, args: named(c.args) };
        case 'cmp': { const l = term(c.l); return { c: 'cmp', op: c.op, l, r: term(c.r) }; }
        case 'tp': return { c: 'tp', v: slot(c.v) };
        case 'exists': { const v = binder(c.v); return { c: 'exists', v, body: cond(c.body) }; }
        case 'refine': { const base = cond(c.base); return fold(base, named(c.args)); }
        case 'call': throw new DogwoodError('in `def temporal` body: macro-in-macro is not supported');
      }
    });
    return { cond, term };
  }

  // ---- After a block is expanded, nothing of the macro syntax may be left in it.

  const residue = (what: string): never => { throw new DogwoodError(`macro residue survived expansion: ${what}`); };
  function residueSlot(s: Slot): void {
    if (s.sigil) residue(`unsubstituted reference \`${s.sigil}${s.name}\` in a binder position`);
  }
  function residueWindow(w: Window): void {
    if (hasOwn(w, 'param')) residue(`unsubstituted reference \`?${w.param}\` in a \`within\` position`);
  }
  const residueTerm = guarded((t: Term): void => {
    switch (t.t) {
      case 'param': return residue(`unsubstituted reference \`?${t.name}\``);
      case 'binderref': return residue(`unsubstituted reference \`$${t.name}\``);
      case 'array': for (const x of t.items) residueTerm(x); return;
      case 'sum': residueSlot(t.v); for (const b of t.for) residueSlot(b); noResidue(t.body); return;
      case 'count': for (const b of t.for) residueSlot(b); noResidue(t.body); return;
      case 'aggcall': return residue(`unexpanded macro call \`${t.name}\``);
      case 'arith': residueTerm(t.l); residueTerm(t.r); return;
      default: return;
    }
  });
  const noResidue = guarded((c: Cond): void => {
    switch (c.c) {
      case 'and': noResidue(c.l); noResidue(c.r); return;
      case 'not': noResidue(c.e); return;
      case 'formerly':
      case 'previous': residueWindow(c.w); noResidue(c.body); return;
      case 'since': residueWindow(c.w); noResidue(c.left); noResidue(c.right); return;
      case 'pred': for (const a of c.args) residueTerm(a.value); return;
      case 'cmp': residueTerm(c.l); residueTerm(c.r); return;
      case 'tp': residueSlot(c.v); return;
      case 'exists': residueSlot(c.v); noResidue(c.body); return;
      case 'call': return residue(`unexpanded macro call \`${c.name}\``);
      case 'sigil': return residue(`unsubstituted reference \`?${c.name}\``);
      case 'refine': return residue('an unfolded field-injection refinement');
    }
  });

  const out = file.policies.map((p) => ({
    ...p,
    conditions: p.conditions.map((x) => {
      const expr = expandExpr(x.expr);
      // Pasting arguments into bodies builds trees deeper than anything that was written: each finished condition is measured.
      checkTreeDepth(expr, 'expr', 'macro expansion');
      return { unless: x.unless, expr };
    }),
  }));

  // The backstop before lowering: no clause may be larger than the budget, whatever built it.
  for (const p of out) {
    for (const x of p.conditions) {
      if (exprSize(x.expr) > MAX_NODES) throw new DogwoodError(`lowering exceeds the node budget of ${MAX_NODES}`);
    }
  }
  // A `?principal` or `?resource` still in a condition makes the policy a template, which cannot be loaded.
  if (templateSlot) {
    for (const p of out) {
      const stack = p.conditions.map((x) => x.expr).reverse();
      for (let e = stack.pop(); e; e = stack.pop()) {
        if (e.t === 'slot') throw new DogwoodError(`unbound slot ?${e.name}`);
        const below = children(e);
        for (let i = below.length - 1; i >= 0; i--) stack.push(below[i]!);
      }
    }
  }
  return out;
}
