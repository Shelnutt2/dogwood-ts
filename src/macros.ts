import { DogwoodError } from './lexer.ts';
import type { Binder, Cond, Expr, Macro, MacroArg, NamedArg, Policy, Term, Window } from './ast.ts';

type Env = Map<string, MacroArg>;
const MAX_DEPTH = 64;
const MAX_NODES = 100_000;

export function expandPolicies(policies: Policy[], macros: Map<string, Macro>): Policy[] {
  let fresh = 0;
  let nodes = 0;
  const budget = () => { if (++nodes > MAX_NODES) throw new DogwoodError('macro expansion is too large'); };

  const find = (name: string, dialect: Macro['dialect'], argc: number): Macro => {
    const m = macros.get(`${dialect}:${name}`);
    if (!m) throw new DogwoodError(`unknown ${dialect} macro '${name}'`);
    if (m.params.length !== argc) throw new DogwoodError(`macro '${name}' takes ${m.params.length} arguments, got ${argc}`);
    return m;
  };

  // Each expansion gets its own `$binder` suffix, so binders cannot capture caller names.
  function call(name: string, args: MacroArg[], env: Env, tag: string, depth: number): { m: Macro; env: Env; tag: string } {
    if (depth > MAX_DEPTH) throw new DogwoodError('macro recursion is too deep');
    const m = find(name, 'temporal', args.length);
    const inner: Env = new Map(m.params.map((p, i) => [p, resolveArg(args[i]!, env, tag, depth)]));
    return { m, env: inner, tag: `${++fresh}` };
  }
  function resolveArg(a: MacroArg, env: Env, tag: string, depth: number): MacroArg {
    if (a.cond?.c === 'sigil') return param(env, a.cond.name);
    const out: MacroArg = {};
    if (a.window) out.window = window(a.window, env);
    const both = Boolean(a.cond && a.term);
    let err: unknown;
    const quiet = <T>(f: () => T): T | undefined => {
      try { return f(); } catch (e) { if (!both || !(e instanceof DogwoodError)) throw e; err = e; return undefined; }
    };
    if (a.cond) out.cond = quiet(() => cond(a.cond!, env, tag, depth));
    if (a.term) out.term = quiet(() => term(a.term!, env, tag, depth));
    if (both && !out.cond && !out.term) throw err;
    return out;
  }
  function param(env: Env, name: string): MacroArg {
    const v = env.get(name);
    if (!v) throw new DogwoodError(`unbound macro parameter ?${name}`);
    return v;
  }
  function window(w: Window, env: Env): Window {
    if (!('param' in w)) return w;
    const v = param(env, w.param).window;
    if (!v) throw new DogwoodError(`?${w.param} must be a time interval`);
    return v;
  }
  function slot(s: { name: string; sigil?: '?' | '$' }, env: Env, tag: string): { name: string } {
    if (s.sigil === '$') return { name: `$${s.name}#${tag}` };
    if (s.sigil === '?') {
      const v = param(env, s.name).term;
      if (v?.t !== 'var') throw new DogwoodError(`?${s.name} must be a bare name`);
      return { name: v.name };
    }
    if (env.size) throw new DogwoodError(`a macro body must write binders as $name or ?name, not '${s.name}'`);
    return { name: s.name };
  }
  const binders = (bs: Binder[], env: Env, tag: string): Binder[] => bs.map((b) => ({ ...slot(b, env, tag), type: b.type }));
  const named = (a: NamedArg[], env: Env, tag: string, depth: number): NamedArg[] =>
    a.map((n) => ({ path: n.path, value: term(n.value, env, tag, depth) }));

  function term(t: Term, env: Env, tag: string, depth: number): Term {
    budget();
    switch (t.t) {
      case 'param': {
        const v = param(env, t.name).term;
        if (!v) throw new DogwoodError(`?${t.name} must be a value`);
        return v;
      }
      case 'binderref': return { t: 'var', name: `$${t.name}#${tag}` };
      case 'var':
        if (env.size) throw new DogwoodError(`a macro body must write variables as $name or ?name, not '${t.name}'`);
        return t;
      case 'array': return { t: 'array', items: t.items.map((x) => term(x, env, tag, depth)) };
      case 'arith': return { t: 'arith', op: t.op, l: term(t.l, env, tag, depth), r: term(t.r, env, tag, depth) };
      case 'count': return { t: 'count', for: binders(t.for, env, tag), body: cond(t.body, env, tag, depth) };
      case 'sum': return { t: 'sum', v: slot(t.v, env, tag), for: binders(t.for, env, tag), body: cond(t.body, env, tag, depth) };
      case 'aggcall': {
        const x = call(t.name, t.args, env, tag, depth + 1);
        const e = x.m.expr;
        if (e?.t !== 'temporal' || e.cond.c !== 'cmp') throw new DogwoodError(`macro '${t.name}' is not an aggregate`);
        return term(e.cond.l, x.env, x.tag, depth + 1);
      }
      default: return t;
    }
  }
  function cond(c: Cond, env: Env, tag: string, depth: number): Cond {
    budget();
    switch (c.c) {
      case 'and': return { c: 'and', l: cond(c.l, env, tag, depth), r: cond(c.r, env, tag, depth) };
      case 'not': return { c: 'not', e: cond(c.e, env, tag, depth) };
      case 'formerly':
      case 'previous': return { c: c.c, w: window(c.w, env), body: cond(c.body, env, tag, depth) };
      case 'since': return { c: 'since', left: cond(c.left, env, tag, depth), w: window(c.w, env), right: cond(c.right, env, tag, depth) };
      case 'pred': return { ...c, args: named(c.args, env, tag, depth) };
      case 'cmp': return { c: 'cmp', op: c.op, l: term(c.l, env, tag, depth), r: term(c.r, env, tag, depth) };
      case 'exists': return { c: 'exists', v: binders([c.v], env, tag)[0]!, body: cond(c.body, env, tag, depth) };
      case 'tp': return { c: 'tp', v: slot(c.v, env, tag) };
      case 'sigil': {
        const v = param(env, c.name).cond;
        if (!v) throw new DogwoodError(`?${c.name} must be a condition`);
        return v;
      }
      case 'refine': {
        const base = cond(c.base, env, tag, depth);
        if (base.c !== 'pred') throw new DogwoodError('only a single predicate can be refined with { ... }');
        return { ...base, args: [...base.args, ...named(c.args, env, tag, depth)] };
      }
      case 'call': {
        const x = call(c.name, c.args, env, tag, depth + 1);
        if (!x.m.cond) throw new DogwoodError(`macro '${c.name}' is not a condition`);
        return cond(x.m.cond, x.env, x.tag, depth + 1);
      }
    }
  }
  function expr(e: Expr, slots: Map<string, Expr>, depth: number): Expr {
    budget();
    const go = (x: Expr) => expr(x, slots, depth);
    switch (e.t) {
      case 'lit':
      case 'var': return e;
      case 'slot': {
        const v = slots.get(e.name);
        if (!v) throw new DogwoodError(`unbound slot ?${e.name}`);
        return v;
      }
      case 'temporal': return { t: 'temporal', cond: cond(e.cond, new Map(), '0', 0) };
      case 'call': {
        if (depth > MAX_DEPTH) throw new DogwoodError('macro recursion is too deep');
        const m = find(e.name, 'cedar', e.args.length);
        const inner = new Map(m.params.map((p, i) => [p, go(e.args[i]!)]));
        return expr(m.expr!, inner, depth + 1);
      }
      case 'or':
      case 'and': return { t: e.t, l: go(e.l), r: go(e.r) };
      case 'not':
      case 'neg': return { t: e.t, e: go(e.e) };
      case 'bin': return { ...e, l: go(e.l), r: go(e.r) };
      case 'attr':
      case 'has':
      case 'like': return { ...e, e: go(e.e) };
      case 'is': return { ...e, e: go(e.e), in: e.in && go(e.in) };
      case 'if': return { t: 'if', c: go(e.c), a: go(e.a), b: go(e.b) };
      case 'set': return { t: 'set', items: e.items.map(go) };
      case 'record': return { t: 'record', fields: e.fields.map(([k, v]) => [k, go(v)]) };
      case 'method': return { ...e, e: go(e.e), args: e.args.map(go) };
      case 'ext':
      case 'pcall': return { ...e, args: e.args.map(go) };
      case 'provider': return e;
    }
  }
  return policies.map((p) => ({ ...p, conditions: p.conditions.map((x) => ({ unless: x.unless, expr: expr(x.expr, new Map(), 0) })) }));
}
