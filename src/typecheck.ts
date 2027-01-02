/**
 * Cedar's policy validator, strict mode, for the Cedar part of a rule: the
 * scope and every plain `when { ... }` / `unless { ... }` condition.
 *
 * This is a port of the rules in Cedar 4.16 (`validator/typecheck.rs`,
 * `validator/types.rs`, `validator/rbac.rs`), which is what the Dogwood
 * reference runs on the Cedar it lowers a policy set to. A rule is checked
 * once per request environment (each action, times the principal and resource
 * types it applies to), as the conjunction
 * `principal-scope && (action-scope && (resource-scope && conditions))`.
 * Environments a check cannot tell apart are checked once between them
 * (`typecheck-envs.ts`); the findings are those of checking each.
 *
 * Like the reference (`dogwood-language/src/validate.rs`), two findings that
 * Cedar itself only warns about are errors here: a scope no action applies
 * to, and a rule whose condition is false in every environment.
 *
 * Not modelled: policy templates (`?principal`), partial schemas, Cedar's
 * permissive mode and validation levels. A `temporal { ... }` block is a
 * `Bool`, as it is after the reference hoists it to `context.<id>`.
 */
import type { ActionScope, EntityScope, Expr, Policy } from './ast.ts';
import { BOOL, LONG, STRING, actionUid, isActionType, showType, type ActionInfo, type Attr, type CedarSchema, type ExtName, type Ty, type WrittenSchema } from './cedar-schema.ts';
import { EngineLimitError } from './errors.ts';
import { checksEveryEnvironment, typecheckObserver } from './internal/typecheck-mode.ts';
import { DogwoodError } from './lexer.ts';
import { own } from './own.ts';
import { ClassReader, EnvSpace, OneEnv, type EntityLiteral, type EnvReader, type Grafted, type SharedFacts } from './typecheck-envs.ts';
import { extension } from './values.ts';

export interface TypecheckOptions {
  /**
   * The declared type of an expression this checker does not model (an
   * information-provider call, say). Return undefined to reject the expression.
   */
  leafType?: (e: Expr) => Ty | undefined;
}
/**
 * `kind` says which of the reference's checks the finding corresponds to:
 * `syntax` is what its parser or lowering refuses (a built-in called with the
 * wrong number of arguments, an unknown method), `type` a Cedar validation
 * error, `promoted` one of the two Cedar validation warnings the reference
 * treats as errors (no applicable action, impossible policy), `context` a
 * read of the request context that lowering would change the meaning of, and
 * `schema` a defect of the schema itself (`policy` is -1).
 */
export interface TypeFinding { policy: number; kind: 'syntax' | 'type' | 'promoted' | 'context' | 'schema'; message: string }

/**
 * Nesting depth of a condition before it is refused. The check recurses, so
 * this bounds the stack; a deeper condition is an error, never an overflow.
 * The reference refuses an expression nested deeper than 32, so this is not
 * a limit a policy the reference accepts can meet.
 */
export const MAX_EXPR_DEPTH = 128;

// ---------------------------------------------------------------- the Cedar core expression

/** An entity literal carries `uid`, which is `actionUid(type, id)`: the key of the action it names, if it names one. */
type Lit = boolean | string | { k: 'long'; v: bigint } | { k: 'entity'; type: string; id: string; uid: string };
type BinOp = '==' | '<' | '<=' | '+' | '-' | '*' | 'in' | 'contains' | 'containsAll' | 'containsAny' | 'hasTag' | 'getTag';
/** `id` identifies the expression's shape: two nodes share it exactly when Cedar would call them the same expression. */
type Core = { id: number } & (
  | { k: 'lit'; v: Lit }
  | { k: 'var'; name: 'principal' | 'action' | 'resource' | 'context' }
  | { k: 'if'; c: Core; a: Core; b: Core }
  | { k: 'and' | 'or'; l: Core; r: Core }
  | { k: 'not' | 'neg' | 'isEmpty'; e: Core }
  | { k: 'bin'; op: BinOp; l: Core; r: Core }
  /** `bad`: why the argument of an extension constructor is not a valid literal. */
  | { k: 'ext'; fn: string; args: Core[]; bad: string | undefined }
  | { k: 'attr'; e: Core; name: string }
  | { k: 'has'; e: Core; attrs: string[] }
  | { k: 'like'; e: Core }
  | { k: 'is'; e: Core; type: string }
  | { k: 'set'; items: Core[] }
  | { k: 'record'; fields: [string, Core][] }
  /**
   * A hoisted leaf (temporal block, provider call): typed by declaration.
   * `path` is the context attribute the reference's lowering reads it from,
   * which is how Cedar's messages name it. `hoisted` says which of the
   * reference's two passes adds that attribute to the schema.
   */
  | { k: 'leaf'; ty: Ty; path: string[]; hoisted: 'temporal' | 'provider' | undefined }
);

const ext = (name: ExtName): Ty => ({ k: 'ext', name });
const IP = ext('ipaddr'), DECIMAL = ext('decimal'), DATETIME = ext('datetime'), DURATION = ext('duration');
/** `variadic`: Cedar's type checker accepts further arguments of the last type. */
/** A table entry: `ctor` and `variadic` are written only where set, and read with `own`. */
interface ExtFn { args: Ty[]; ret: Ty; ctor?: string; variadic?: boolean }
const EXT_FNS: Record<string, ExtFn> = {
  decimal: { args: [STRING], ret: DECIMAL, ctor: 'a decimal value' },
  ip: { args: [STRING], ret: IP, ctor: 'IP address' },
  datetime: { args: [STRING], ret: DATETIME, ctor: 'a datetime value' },
  duration: { args: [STRING], ret: DURATION, ctor: 'a duration value' },
  lessThan: { args: [DECIMAL, DECIMAL], ret: BOOL }, lessThanOrEqual: { args: [DECIMAL, DECIMAL], ret: BOOL },
  greaterThan: { args: [DECIMAL, DECIMAL], ret: BOOL }, greaterThanOrEqual: { args: [DECIMAL, DECIMAL], ret: BOOL },
  isIpv4: { args: [IP], ret: BOOL }, isIpv6: { args: [IP], ret: BOOL }, isLoopback: { args: [IP], ret: BOOL }, isMulticast: { args: [IP], ret: BOOL },
  isInRange: { args: [IP, IP], ret: BOOL, variadic: true },
  offset: { args: [DATETIME, DURATION], ret: DATETIME }, durationSince: { args: [DATETIME, DATETIME], ret: DURATION },
  toDate: { args: [DATETIME], ret: DATETIME }, toTime: { args: [DATETIME], ret: DURATION },
  toMilliseconds: { args: [DURATION], ret: LONG }, toSeconds: { args: [DURATION], ret: LONG }, toMinutes: { args: [DURATION], ret: LONG },
  toHours: { args: [DURATION], ret: LONG }, toDays: { args: [DURATION], ret: LONG },
};
const CORE_METHODS: Record<string, number> = { contains: 1, containsAll: 1, containsAny: 1, hasTag: 1, getTag: 1, isEmpty: 0 };
/** Words that cannot be a Cedar identifier; a `has` path using one is lowered as Cedar 4.11 lowered every path. */
const RESERVED = new Set(['true', 'false', 'if', 'then', 'else', 'in', 'is', 'like', 'has', '__cedar']);

/** Lowers policy expressions to the Cedar core, as the reference's `cedarify` does, giving every shape an id. */
class Lowering {
  private shapes = new Map<string, number>();
  private leaves = 0;
  /** Entity literals and `is` types met in conditions; checked once per rule. */
  uids: EntityLiteral[] = [];
  isTypes: string[] = [];
  /** Does the rule read `context` other than through one of its attributes? */
  wholeContext = false;
  hoistedAttr: string | null = null;
  /** The context attribute of each temporal leaf of the rule, in order. */
  temporal: string[] = [];
  /** Does the rule have a provider leaf? */
  provider = false;
  /** What the reference's parser refuses but Cedar's own would pass on to its type checker. */
  syntax: string[] = [];
  private options: TypecheckOptions;
  /** The key the reference mints for the rule (`policy_<n>`), the prefix of its hoisted context attributes. */
  private rule: string;
  constructor(options: TypecheckOptions, rule: string) { this.options = options; this.rule = rule; }

  private intern(key: string): number {
    let id = this.shapes.get(key);
    if (id === undefined) this.shapes.set(key, (id = this.shapes.size));
    return id;
  }
  lit(v: Lit): Core {
    const key = typeof v === 'object' ? (v.k === 'long' ? `n${v.v}` : `e${v.uid}`) : `${typeof v === 'string' ? 's' : 'b'}${v}`;
    return { k: 'lit', v, id: this.intern(`L${key}`) };
  }
  variable(name: 'principal' | 'action' | 'resource' | 'context'): Core { return { k: 'var', name, id: this.intern(`V${name}`) }; }
  and(l: Core, r: Core): Core { return { k: 'and', l, r, id: this.intern(`&${l.id},${r.id}`) }; }
  not(e: Core): Core { return { k: 'not', e, id: this.intern(`!${e.id}`) }; }
  bin(op: BinOp, l: Core, r: Core): Core { return { k: 'bin', op, l, r, id: this.intern(`B${op}:${l.id},${r.id}`) }; }
  /** The shape id of `base.name`, whether or not the policy wrote that expression. */
  attrId(base: number, name: string): number { return this.intern(`A${base}:${name}`); }
  attr(e: Core, name: string): Core { return { k: 'attr', e, name, id: this.attrId(e.id, name) }; }
  has(e: Core, attrs: string[]): Core { return { k: 'has', e, attrs, id: this.intern(`H${e.id}:${JSON.stringify(attrs)}`) }; }
  is(e: Core, type: string): Core { this.isTypes.push(type); return { k: 'is', e, type, id: this.intern(`S${e.id}:${type}`) }; }
  set(items: Core[]): Core { return { k: 'set', items, id: this.intern(`[${items.map((x) => x.id).join(',')}]`) }; }
  entity(u: { type: string; id: string }): Core {
    const uid = actionUid(u.type, u.id);
    this.uids.push({ type: u.type, id: u.id, uid });
    return this.lit({ k: 'entity', type: u.type, id: u.id, uid });
  }

  /** The base of `base.attr` or `base has attr`: reading `context` through an attribute is what hoisting preserves. */
  private base(e: Expr, attr: string, depth: number): Core {
    if (e.t === 'var' && e.name === 'context') {
      if (isHoistedName(attr)) this.hoistedAttr ??= attr;
      return this.variable('context');
    }
    return this.expr(e, depth);
  }

  expr(e: Expr, depth = 0): Core {
    if (depth > MAX_EXPR_DEPTH) throw new DogwoodError(`a condition is nested more than ${MAX_EXPR_DEPTH} levels deep`);
    const go = (x: Expr) => this.expr(x, depth + 1);
    switch (e.t) {
      case 'lit': {
        const v = e.v;
        if (typeof v !== 'object') return this.lit(v);
        if (v.k === 'long') return this.lit({ k: 'long', v: v.v });
        if (v.k === 'entity') return this.entity(v);
        if (v.k === 'set' || v.k === 'record') throw new DogwoodError('a set or record value is not a literal');
        // A folded extension constructor: in Cedar, a call with a literal argument.
        const written = own(e, 'ext');
        const fn = written?.[0] ?? (v.k === 'ip' ? 'ip' : v.k);
        const arg = this.lit(written?.[1] ?? JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? String(x) : x)));
        return { k: 'ext', fn, args: [arg], bad: undefined, id: this.intern(`X${fn}:${arg.id}`) };
      }
      case 'var':
        if (e.name === 'context') this.wholeContext = true;
        return this.variable(e.name);
      case 'and': case 'or': {
        const l = go(e.l), r = go(e.r);
        return e.t === 'and' ? this.and(l, r) : { k: 'or', l, r, id: this.intern(`|${l.id},${r.id}`) };
      }
      case 'not': return this.not(go(e.e));
      case 'neg': { const x = go(e.e); return { k: 'neg', e: x, id: this.intern(`-${x.id}`) }; }
      case 'bin': {
        const l = go(e.l), r = go(e.r);
        switch (e.op) {
          case '!=': return this.not(this.bin('==', l, r));
          case '>': return this.not(this.bin('<=', l, r));
          case '>=': return this.not(this.bin('<', l, r));
          case '==': case '<': case '<=': case '+': case '-': case '*': case 'in': return this.bin(e.op, l, r);
          default: throw new DogwoodError(`unknown operator '${e.op}'`);
        }
      }
      case 'attr': return this.attr(this.base(e.e, e.name, depth + 1), e.name);
      case 'has': {
        const base = this.base(e.e, e.path[0]!, depth + 1);
        if (e.path.length === 1 || e.path.every((a) => !RESERVED.has(a))) return this.has(base, e.path);
        if (depth + e.path.length > MAX_EXPR_DEPTH) throw new DogwoodError(`a condition is nested more than ${MAX_EXPR_DEPTH} levels deep`);
        let test = this.has(base, [e.path[0]!]);
        let at = this.attr(base, e.path[0]!);
        for (const a of e.path.slice(1)) { test = this.and(test, this.has(at, [a])); at = this.attr(at, a); }
        return test;
      }
      case 'like': { const x = go(e.e); return { k: 'like', e: x, id: this.intern(`K${x.id}:${JSON.stringify([e.pattern, e.stars])}`) }; }
      case 'is': {
        const x = go(e.e);
        const test = this.is(x, e.type);
        return e.in ? this.and(test, this.bin('in', x, go(e.in))) : test;
      }
      case 'if': { const c = go(e.c), a = go(e.a), b = go(e.b); return { k: 'if', c, a, b, id: this.intern(`I${c.id},${a.id},${b.id}`) }; }
      case 'set': return this.set(e.items.map(go));
      case 'record': {
        const fields = e.fields.map(([k, v]): [string, Core] => [k, go(v)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        return { k: 'record', fields, id: this.intern(`{${fields.map(([k, v]) => `${JSON.stringify(k)}:${v.id}`).join(',')}}`) };
      }
      case 'method': {
        const core = Object.hasOwn(CORE_METHODS, e.name);
        const f = own(EXT_FNS, e.name);
        if (core || (f && !own(f, 'ctor'))) {
          const args = [go(e.e), ...e.args.map(go)];
          // The reference's parser fixes the arity of every built-in method. Cedar's parser does so
          // only for its own operators; an extension function's arity is left to its type checker.
          const arity = core ? own(CORE_METHODS, e.name)! : f!.args.length - 1;
          if (e.args.length !== arity) {
            const wrong = `\`${e.name}\` takes ${arity ? 'exactly one argument' : 'no arguments'}, got ${e.args.length}`;
            if (core) throw new DogwoodError(wrong);
            this.syntax.push(wrong);
          }
          if (e.name === 'isEmpty') return { k: 'isEmpty', e: args[0]!, id: this.intern(`Y${args[0]!.id}`) };
          if (core) return this.bin(e.name as BinOp, args[0]!, args[1]!);
          return { k: 'ext', fn: e.name, args, bad: undefined, id: this.intern(`X${e.name}:${args.map((a) => a.id).join(',')}`) };
        }
        if (f) throw new DogwoodError(`\`${e.name}\` is a function, not a method`);
        return this.leaf(e, `unknown method \`${e.name}\``, [`${this.rule}_leaf_${this.leaves}`]);
      }
      case 'ext': {
        const args = e.args.map(go);
        if (e.args.length !== 1) this.syntax.push(`\`${e.name}\` takes exactly one argument, got ${e.args.length}`);
        const node: Extract<Core, { k: 'ext' }> = { k: 'ext', fn: e.name, args, bad: undefined, id: this.intern(`X${e.name}:${args.map((a) => a.id).join(',')}`) };
        const only = e.args.length === 1 ? e.args[0]! : undefined;
        if (only?.t === 'lit' && typeof only.v === 'string') {
          try { extension(e.name, only.v); } catch (err) {
            if (!(err instanceof DogwoodError)) throw err;
            node.bad = `failed to parse as ${own(own(EXT_FNS, e.name), 'ctor') ?? e.name}: \`"${rustEscape(only.v)}"\``;
          }
        }
        return node;
      }
      case 'temporal': {
        const name = `${this.rule}__temporal_${this.leaves}`;
        this.temporal.push(name);
        return { k: 'leaf', ty: BOOL, path: [name], hoisted: 'temporal', id: this.intern(`T${this.leaves++}`) };
      }
      // A provider call with its output methods is one value, read from `context.providers`.
      case 'provider': {
        const leaf = this.leaf(e, `unresolved call to \`${e.call.name}\``, ['providers', `${this.rule}_p_${this.leaves}`], 'provider');
        this.provider = true;
        return leaf;
      }
      case 'slot': throw new DogwoodError(`unexpanded macro parameter ?${e.name}`);
      case 'call': case 'pcall': return this.leaf(e, `unresolved call to \`${e.name}\``, [`${this.rule}_leaf_${this.leaves}`]);
      default: return this.leaf(e, 'unsupported expression', [`${this.rule}_leaf_${this.leaves}`]);
    }
  }
  private leaf(e: Expr, otherwise: string, path: string[], hoisted?: 'provider'): Core {
    const ty = own(this.options, 'leafType')?.(e);
    if (!ty) throw new DogwoodError(otherwise);
    return { k: 'leaf', ty, path, hoisted, id: this.intern(`T${this.leaves++}`) };
  }
}

/** A context attribute name the reference reserves for a hoisted leaf (`api.rs`, `is_hoisted_name`). */
export function isHoistedName(name: string): boolean {
  if (name === 'providers') return true;
  const i = name.lastIndexOf('__temporal_');
  return i >= 0 && /^[0-9]+$/.test(name.slice(i + '__temporal_'.length));
}

// ---------------------------------------------------------------- types

const TRUE: Ty = { k: 'bool', v: true }, FALSE: Ty = { k: 'bool', v: false };
const ANY_ENTITY: Ty = { k: 'anyEntity' }, ANY_SET: Ty = { k: 'set', of: undefined };
const ANY_RECORD: Ty = { k: 'record', attrs: new Map(), open: true };
const SET_OF_ENTITIES: Ty = { k: 'set', of: ANY_ENTITY };
const isTrue = (t: Ty | null): boolean => t?.k === 'bool' && t.v === true;
const isFalse = (t: Ty | null): boolean => t?.k === 'bool' && t.v === false;

/**
 * Answers about a pair of set or record types, kept by identity. A type built from common types is a
 * graph whose nodes are shared (forty declarations that each name the one before twice are forty
 * records), and a comparison that walked it as a tree would take 2^40 steps: each pair is compared once.
 */
class Pairs<R> {
  private readonly seen = new WeakMap<Ty, WeakMap<Ty, R>>();
  get(a: Ty, b: Ty): R | undefined { return this.seen.get(a)?.get(b); }
  set(a: Ty, b: Ty, r: R): R {
    let of = this.seen.get(a);
    if (!of) this.seen.set(a, (of = new WeakMap()));
    of.set(b, r);
    return r;
  }
}
const compound = (a: Ty, b: Ty): boolean => (a.k === 'record' || a.k === 'set') && (b.k === 'record' || b.k === 'set');
const equalPairs = new Pairs<boolean>();
const subtypePairs = [new Pairs<boolean>(), new Pairs<boolean>()] as const;
const orderPairs = new Pairs<number>();

export function typeEquals(a: Ty, b: Ty): boolean {
  if (a === b) return true;
  if (a.k !== b.k) return false;
  if (!compound(a, b)) return typeEqualsOnce(a, b);
  return equalPairs.get(a, b) ?? equalPairs.set(a, b, typeEqualsOnce(a, b));
}
function typeEqualsOnce(a: Ty, b: Ty): boolean {
  switch (a.k) {
    case 'bool': return a.v === (b as typeof a).v;
    case 'entity': case 'ext': return a.name === (b as typeof a).name;
    case 'set': { const o = (b as typeof a).of; return a.of === undefined || o === undefined ? a.of === o : typeEquals(a.of, o); }
    case 'record': {
      const o = b as typeof a;
      if (a.open !== o.open || a.attrs.size !== o.attrs.size) return false;
      for (const [k, x] of a.attrs) { const y = o.attrs.get(k); if (!y || x.required !== y.required || !typeEquals(x.ty, y.ty)) return false; }
      return true;
    }
    default: return true;
  }
}
/** Cedar's `Type::is_subtype`; `strict` selects strict or permissive mode. */
export function isSubtype(a: Ty, b: Ty, strict: boolean): boolean {
  if (a === b) return true;
  if (!compound(a, b)) return isSubtypeOnce(a, b, strict);
  const pairs = subtypePairs[strict ? 1 : 0];
  return pairs.get(a, b) ?? pairs.set(a, b, isSubtypeOnce(a, b, strict));
}
function isSubtypeOnce(a: Ty, b: Ty, strict: boolean): boolean {
  switch (a.k) {
    case 'never': return true;
    case 'bool': return b.k === 'bool' && (b.v === undefined || a.v === b.v);
    case 'long': case 'string': return b.k === a.k;
    case 'set': return b.k === 'set' && (b.of === undefined || (a.of !== undefined && isSubtype(a.of, b.of, strict)));
    case 'record': {
      if (b.k !== 'record' || (a.open && !b.open)) return false;
      const attrs = () => [...b.attrs].every(([k, y]) => {
        const x = a.attrs.get(k);
        return x !== undefined && (strict ? x.required === y.required : x.required || !y.required) && isSubtype(x.ty, y.ty, strict);
      });
      return (b.open && !strict && attrs()) || (a.attrs.size === b.attrs.size && attrs());
    }
    case 'entity': return b.k === 'entity' ? a.name === b.name : b.k === 'anyEntity' && !strict;
    case 'anyEntity': return b.k === 'anyEntity';
    case 'ext': return b.k === 'ext' && a.name === b.name;
  }
}
/** The strict least upper bound of two types, or null when they are not compatible. */
export function leastUpperBound(a: Ty, b: Ty): Ty | null {
  if (isSubtype(a, b, true)) return b;
  if (isSubtype(b, a, true)) return a;
  if (a.k === 'bool' && b.k === 'bool') return BOOL;
  if (a.k === 'set' && b.k === 'set') {
    if (!a.of || !b.of) return ANY_SET;
    const of = leastUpperBound(a.of, b.of);
    return of && { k: 'set', of };
  }
  if (a.k === 'record' && b.k === 'record') {
    if (a.attrs.size !== b.attrs.size) return null;
    const attrs = new Map<string, Attr>();
    for (const [k, x] of a.attrs) {
      const y = b.attrs.get(k);
      const ty = y && leastUpperBound(x.ty, y.ty);
      if (!y || !ty || x.required !== y.required) return null;
      attrs.set(k, { ty, required: x.required });
    }
    return { k: 'record', attrs, open: a.open || b.open };
  }
  return null;
}

const str = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
/** Cedar's ordering of names: by the last segment, then by the namespace. */
const compareNames = (x: string, y: string): number => {
  const p = x.split('::'), q = y.split('::');
  return str(p.pop()!, q.pop()!) || str(p.join('\0'), q.join('\0')) || p.length - q.length;
};
/** Cedar's ordering of types (the derived `Ord` of its `Type`): the order diagnostics list them in. */
function compareTypes(a: Ty, b: Ty): number {
  if (a === b) return 0;
  if (!compound(a, b)) return compareTypesOnce(a, b);
  return orderPairs.get(a, b) ?? orderPairs.set(a, b, compareTypesOnce(a, b));
}
function compareTypesOnce(a: Ty, b: Ty): number {
  const rank = (t: Ty) => ['never', 'bool', 'long', 'string', 'anyEntity', 'entity', 'set', 'record', 'ext'].indexOf(t.k);
  const name = compareNames;
  if (a.k !== b.k) return rank(a) - rank(b);
  switch (a.k) {
    case 'bool': { const n = (v?: boolean) => (v === undefined ? 0 : v ? 1 : 2); return n(a.v) - n((b as typeof a).v); }
    case 'entity': case 'ext': return name(a.name, (b as typeof a).name);
    case 'set': { const o = (b as typeof a).of; return a.of && o ? compareTypes(a.of, o) : (a.of ? 1 : 0) - (o ? 1 : 0); }
    case 'record': {
      const x = [...a.attrs].sort((m, n) => str(m[0], n[0])), y = [...(b as typeof a).attrs].sort((m, n) => str(m[0], n[0]));
      for (let i = 0; i < Math.min(x.length, y.length); i++) {
        const c = str(x[i]![0], y[i]![0]) || compareTypes(x[i]![1].ty, y[i]![1].ty) || Number(x[i]![1].required) - Number(y[i]![1].required);
        if (c) return c;
      }
      return x.length - y.length || Number((b as typeof a).open) - Number(a.open);
    }
    default: return 0;
  }
}
const incompatible = (types: Ty[]): string => {
  const shown = [...new Set([...types].sort(compareTypes).map(showType))];
  return `the types ${shown.length <= 2 ? shown.join(' and ') : `${shown.slice(0, -1).join(', ')}, and ${shown.at(-1)}`} are not compatible`;
};
/** A string as Rust's `escape_debug` prints it, which is how Cedar quotes names in diagnostics. */
function rustEscape(s: string, singleQuote = false): string {
  let out = '';
  for (const c of s) {
    const simple = own({ '\0': '\\0', '\t': '\\t', '\r': '\\r', '\n': '\\n', '\\': '\\\\', '"': '\\"' } as Record<string, string>, c);
    if (simple) out += simple;
    else if (c === "'" && singleQuote) out += "\\'";
    else out += c !== ' ' && /[\p{C}\p{Z}]/u.test(c) ? `\\u{${c.codePointAt(0)!.toString(16)}}` : c;
  }
  return out;
}
const isIdent = (s: string): boolean => /^[_a-zA-Z][_a-zA-Z0-9]*$/.test(s) && !RESERVED.has(s);

// ---------------------------------------------------------------- one request environment

type Caps = ReadonlySet<string>;
const NO_CAPS: Caps = new Set<string>();
const union = (a: Caps, b: Caps): Caps => (a.size === 0 ? b : b.size === 0 ? a : new Set([...a, ...b]));
const intersect = (a: Caps, b: Caps): Caps => (a.size === 0 || b.size === 0 ? NO_CAPS : new Set([...a].filter((x) => b.has(x))));
const attrCap = (on: number, attr: string): string => `a${on}:${attr}`;
const tagCap = (on: number, tag: number): string => `t${on}:${tag}`;

/**
 * The result of checking one expression (Cedar's `TypecheckAnswer`). A failed
 * answer may still carry a type: `a && <error>` is a Bool.
 */
interface Ans { ok: boolean; ty: Ty | null; caps: Caps }
const succ = (ty: Ty | null, caps: Caps = NO_CAPS): Ans => ({ ok: true, ty, caps });
const failed = (ty: Ty | null): Ans => ({ ok: false, ty, caps: NO_CAPS });
const intoFail = (a: Ans): Ans => (a.ok ? failed(a.ty) : a);
const then = (a: Ans, f: (ty: Ty | null, caps: Caps) => Ans): Ans => (a.ok ? f(a.ty, a.caps) : intoFail(f(a.ty, NO_CAPS)));

const isAction = (e: Core): boolean => e.k === 'var' && e.name === 'action';

/**
 * The check of one policy in one request environment. It learns about the
 * environment from `env` and from nothing else, which is what lets one check
 * stand for every environment that answers as its own does
 * (`typecheck-envs.ts`): anything added here that depends on the environment
 * is to be a method of `EnvReader`.
 */
class EnvChecker {
  errors: string[] = [];
  /** The type each checked node was given, for naming attribute chains in diagnostics. */
  private types = new Map<Core, Ty | null>();
  private s: CedarSchema;
  private shared: SharedFacts;
  private env: EnvReader;
  private lower: Lowering;
  constructor(shared: SharedFacts, env: EnvReader, lower: Lowering) { this.s = shared.schema; this.shared = shared; this.env = env; this.lower = lower; }

  private err(m: string): void { this.errors.push(m); }
  /** Where a context attribute is read, as a finding says it: the one thing a finding takes from its environment. */
  private inContext(): string {
    const action = this.env.named();
    return `in context for ${action.type}::"${rustEscape(action.id, true)}"`;
  }

  private lookupAttr(t: Ty, attr: string): Attr | undefined {
    if (t.k === 'record') return t.attrs.get(attr);
    if (t.k === 'entity') return this.s.entityTypes.get(t.name)?.attrs.get(attr);
    return undefined;
  }
  private mayHaveAttr(t: Ty, attr: string): boolean {
    if (t.k === 'never' || t.k === 'anyEntity') return true;
    // An entity type the schema does not declare could have any attribute; an action has none.
    if (t.k === 'entity') return isActionType(t.name) ? false : !this.s.entityTypes.has(t.name) || this.s.entityTypes.get(t.name)!.attrs.has(attr);
    if (t.k === 'record') return t.open || t.attrs.has(attr);
    return false;
  }
  /** Names an attribute access the way Cedar does: the chain of attributes back to an entity or the context. */
  private access(base: Core, t: Ty | null, attr: string): string {
    const attrs = [attr];
    let where = '';
    for (let e = base, ty = t; ; ty = this.types.get(e) ?? null) {
      if (ty?.k === 'entity') { where = ` on entity type \`${ty.name}\``; break; }
      if (e.k === 'leaf') attrs.push(...[...e.path].reverse());
      if (e.k === 'leaf' || (e.k === 'var' && e.name === 'context')) { where = ` ${this.inContext()}`; break; }
      if (e.k !== 'attr') break;
      attrs.push(e.name);
      e = e.e;
    }
    const chain = attrs.reverse().map((a, i) => (isIdent(a) ? (i ? '.' : '') + a : `["${rustEscape(a, true)}"]`)).join('');
    return `\`${chain}\`${where}`;
  }
  private tagTypes(t: Ty): Ty[] {
    const all = t.k === 'entity' ? [this.s.entityTypes.get(t.name)] : [...this.s.entityTypes.values()];
    return all.flatMap((e) => (e?.tags ? [e.tags] : []));
  }
  private lubOrError(types: (Ty | null)[], what: string): Ty | null {
    if (types.some((t) => t === null)) return null;
    let acc: Ty | null = { k: 'never' };
    for (const t of types) { acc = leastUpperBound(acc, t!); if (!acc) break; }
    if (!acc) this.err(incompatible(types as Ty[]));
    return acc;
  }
  /**
   * Whether two operands are equal, where Cedar decides it from literals, and
   * undefined where it does not. `action` stands for the action of this
   * environment: it equals itself, and an entity literal that names it.
   */
  private literalsEqual(l: Core, r: Core): boolean | undefined {
    const la = isAction(l), ra = isAction(r);
    if (la && ra) return true;
    if (la || ra) {
      const other = la ? r : l;
      if (other.k !== 'lit') return undefined;
      return typeof other.v === 'object' && other.v.k === 'entity' ? this.env.actionIs(other.v.uid) : false;
    }
    return l.k === 'lit' && r.k === 'lit' ? literalEquals(l.v, r.v) : undefined;
  }
  /** An operand of `in` that is an entity literal, `null` for `action` (the action of this environment), undefined for anything else. */
  private entityOperand(e: Core): EntityLiteral | null | undefined {
    if (isAction(e)) return null;
    return e.k === 'lit' && typeof e.v === 'object' && e.v.k === 'entity' ? e.v : undefined;
  }
  private descendentOf(l: string, r: string): boolean {
    if (l === r || this.s.entityTypes.get(r)?.descendants.has(l)) return true;
    // Only an action of the type `r` has members to look among.
    for (const a of this.shared.actionsOfType.get(r) ?? []) {
      for (const d of a.descendants) if (this.s.actions.get(d)!.type === l) return true;
    }
    return false;
  }

  expect(prior: Caps, e: Core, expected: Ty[], depth: number): Ans {
    return then(this.check(prior, e, depth), (ty, caps) => {
      if (ty === null) return failed(null);
      // Permissive subtyping on purpose, as in Cedar: "some entity" and "some record" are width checks.
      if (expected.some((x) => isSubtype(ty, x, false))) return succ(ty, caps);
      this.err(`unexpected type: expected ${expected.map(showType).join(', or ')} but saw ${showType(ty)}`);
      return failed(null);
    });
  }

  check(prior: Caps, e: Core, depth: number): Ans {
    const a = this.infer(prior, e, depth);
    if (e.k === 'attr') this.types.set(e, a.ty);
    return a;
  }

  private infer(prior: Caps, e: Core, depth: number): Ans {
    // Lowering already bounds nesting; the margin covers the scope conjunction and the tree of clauses.
    if (depth > MAX_EXPR_DEPTH + 64) throw new DogwoodError('a condition is nested too deeply to type check');
    const d = depth + 1;
    switch (e.k) {
      case 'lit': {
        const v = e.v;
        if (typeof v === 'boolean') return succ(v ? TRUE : FALSE);
        if (typeof v === 'string') return succ(STRING);
        if (v.k === 'long') return succ(LONG);
        // An undeclared type or action is reported once per rule, not per environment.
        const known = isActionType(v.type) ? this.s.actions.has(v.uid) : this.s.entityTypes.has(v.type);
        return known ? succ({ k: 'entity', name: v.type }) : failed(null);
      }
      case 'var':
        if (e.name === 'context') return succ(this.env.context());
        return succ({ k: 'entity', name: e.name === 'action' ? this.env.actionType() : e.name === 'principal' ? this.env.principal() : this.env.resource() });
      case 'leaf': return e.hoisted ? this.hoisted(e, e.hoisted) : succ(e.ty);
      case 'if':
        return then(this.expect(prior, e.c, [BOOL], d), (test, testCaps) => {
          // A test known to be true or false decides which branch is checked at all.
          if (isTrue(test)) return then(this.check(union(prior, testCaps), e.a, d), (ty, caps) => succ(ty, union(caps, testCaps)));
          if (isFalse(test)) return then(this.check(prior, e.b, d), (ty, caps) => succ(ty, caps));
          const a = this.check(union(prior, testCaps), e.a, d);
          const thenAns = a.ok ? succ(a.ty, union(a.caps, testCaps)) : a;
          const elseAns = this.check(prior, e.b, d);
          return then(thenAns, (tyA, capsA) => then(elseAns, (tyB, capsB) => {
            const ty = this.lubOrError([tyA, tyB], 'both branches of a conditional');
            return ty ? succ(ty, intersect(capsB, capsA)) : failed(null);
          }));
        });
      case 'and':
        return then(this.expect(prior, e.l, [BOOL], d), (l, capsL) => {
          if (isFalse(l)) return succ(l);
          // The right side runs only when the left is true, so it may rely on what the left established.
          return then(this.expect(union(prior, capsL), e.r, [BOOL], d), (r, capsR) => {
            if (l && isFalse(r)) return succ(FALSE);
            if (l && isTrue(r)) return succ(l, union(capsL, capsR));
            if (isTrue(l) && r) return succ(r, capsR);
            if (l && r) return succ(BOOL, union(capsL, capsR));
            return failed(BOOL);
          });
        });
      case 'or':
        return then(this.expect(prior, e.l, [BOOL], d), (l, capsL) => {
          if (isTrue(l)) return succ(l, capsL);
          return then(this.expect(prior, e.r, [BOOL], d), (r, capsR) => {
            if (l && isTrue(r)) return succ(TRUE, capsR);
            if (l && isFalse(r)) return succ(l, capsL);
            if (isFalse(l) && r) return succ(r, capsR);
            if (l && r) return succ(BOOL, intersect(capsR, capsL));
            return failed(BOOL);
          });
        });
      case 'not':
        return then(this.expect(prior, e.e, [BOOL], d), (t) => (t ? succ(isTrue(t) ? FALSE : isFalse(t) ? TRUE : BOOL) : failed(BOOL)));
      case 'neg': return then(this.expect(prior, e.e, [LONG], d), () => succ(LONG));
      case 'isEmpty':
        return then(this.expect(prior, e.e, [ANY_SET], d), () => succ(BOOL));
      case 'like': return then(this.expect(prior, e.e, [STRING], d), () => succ(BOOL));
      case 'is':
        return then(this.expect(prior, e.e, [ANY_ENTITY], d), (t) => {
          if (t?.k === 'entity') return succ(t.name === e.type ? TRUE : FALSE);
          return t?.k === 'anyEntity' ? succ(BOOL) : failed(BOOL);
        });
      case 'set': {
        const answers = e.items.map((x) => this.check(prior, x, d));
        const of = this.lubOrError(answers.map((a) => a.ty), 'elements of a set');
        let out: Ans;
        if (e.items.length === 0) { this.err('empty set literals are forbidden in policies'); out = failed(null); }
        else out = of ? succ({ k: 'set', of }) : failed(null);
        return answers.every((a) => a.ok) ? out : intoFail(out);
      }
      case 'record': {
        const answers = e.fields.map(([, v]) => this.check(prior, v, d));
        const out = answers.every((a) => a.ty !== null)
          ? succ({ k: 'record', open: false, attrs: new Map(e.fields.map(([k], i) => [k, { ty: answers[i]!.ty!, required: true }])) })
          : failed(null);
        return answers.every((a) => a.ok) ? out : intoFail(out);
      }
      case 'attr':
        return then(this.expect(prior, e.e, [ANY_ENTITY, ANY_RECORD], d), (t) => {
          if (!t) return failed(null);
          const a = this.lookupAttr(t, e.name);
          if (!a) { this.err(`attribute ${this.access(e.e, t, e.name)} not found`); return failed(null); }
          if (a.required || prior.has(attrCap(e.e.id, e.name))) return succ(a.ty);
          this.err(`unable to guarantee safety of access to optional attribute ${this.access(e.e, t, e.name)}`);
          return failed(a.ty);
        });
      case 'has': return e.attrs.length === 1 ? this.has(prior, e.e, e.attrs[0]!, d) : this.extendedHas(prior, e.e, e.attrs, d);
      case 'ext': return this.extension(prior, e, d);
      case 'bin': return this.binary(prior, e, d);
    }
  }

  /**
   * A hoisted leaf is a read of the context attribute the reference's lowering
   * adds for it, and it adds that only to some actions (see `graftTargets`).
   * A temporal leaf is `context.<name>`; a provider leaf is
   * `context.providers.<name>`, where `providers` may already be declared by
   * a schema that an earlier lowering wrote: the reference then keeps the
   * attribute as declared, optional included, and fills the shared type it
   * names, unless no rule with a provider call reaches any action, in which
   * case it changes nothing and the declaration is all there is.
   */
  private hoisted(e: Extract<Core, { k: 'leaf' }>, pass: 'temporal' | 'provider'): Ans {
    const declared = pass === 'provider' ? this.env.contextAttr('providers') : undefined;
    if (!declared) {
      if (this.env.grafted(pass)) return succ(e.ty);
      this.err(`attribute \`${e.path[0]}\` ${this.inContext()} not found`);
      return failed(null);
    }
    if (!declared.required) {
      this.err(`unable to guarantee safety of access to optional attribute \`providers\` ${this.inContext()}`);
      return failed(e.ty);
    }
    if (this.shared.provider.size) return succ(e.ty);
    const field = e.path[1]!;
    if (declared.ty.k !== 'record' && declared.ty.k !== 'entity') {
      this.err(`unexpected type: expected ${showType(ANY_ENTITY)}, or ${showType(ANY_RECORD)} but saw ${showType(declared.ty)}`);
      return failed(null);
    }
    const a = this.lookupAttr(declared.ty, field);
    if (!a) { this.err(`attribute \`providers.${field}\`${declared.ty.k === 'entity' ? ` on entity type \`${declared.ty.name}\`` : ` ${this.inContext()}`} not found`); return failed(null); }
    if (a.required) return succ(a.ty);
    this.err(`unable to guarantee safety of access to optional attribute \`providers.${field}\` ${this.inContext()}`);
    return failed(a.ty);
  }

  private has(prior: Caps, base: Core, attr: string, d: number): Ans {
    return then(this.expect(prior, base, [ANY_ENTITY, ANY_RECORD], d), (t) => {
      if (!t) return failed(BOOL);
      const a = this.lookupAttr(t, attr);
      if (!a) return succ(this.mayHaveAttr(t, attr) ? BOOL : FALSE);
      const cap = attrCap(base.id, attr);
      // An entity may be missing from the store, so a required attribute is only known present on a record.
      const known = prior.has(cap) || (a.required && t.k === 'record');
      return succ(known ? TRUE : BOOL, new Set([cap]));
    });
  }

  /** `e has a.b.c`: as the chain `e has a && e.a has b && e.a.b has c`, checked in one node (Cedar's `ExtHasAttr`). */
  private extendedHas(prior: Caps, base: Core, attrs: string[], d: number): Ans {
    return then(this.expect(prior, base, [ANY_ENTITY, ANY_RECORD], d), (t0) => {
      if (!t0) return failed(BOOL);
      let ty: Ty = t0, id = base.id, caps = prior, node: Core = base;
      const steps: [boolean | undefined, Caps][] = [];
      for (let i = 0; i < attrs.length; i++) {
        const attr = attrs[i]!;
        if (ty.k !== 'record' && ty.k !== 'entity' && ty.k !== 'anyEntity') {
          this.err(`unexpected type: expected ${showType(ANY_ENTITY)}, or ${showType(ANY_RECORD)} but saw ${showType(ty)}`);
          return failed(BOOL);
        }
        const a = this.lookupAttr(ty, attr);
        const cap = attrCap(id, attr);
        const step: [boolean | undefined, Caps] = a
          ? prior.has(cap) || caps.has(cap) || (a.required && ty.k === 'record') ? [true, NO_CAPS] : [undefined, new Set([cap])]
          : this.mayHaveAttr(ty, attr) ? [undefined, NO_CAPS] : [false, NO_CAPS];
        steps.push(step);
        if (i === attrs.length - 1 || step[0] === false) break;
        const next = union(caps, step[1]);
        if (!a) { this.err(`attribute ${this.access(node, ty, attr)} not found`); return failed(BOOL); }
        if (!a.required && !next.has(cap)) {
          this.err(`unable to guarantee safety of access to optional attribute ${this.access(node, ty, attr)}`);
          return failed(BOOL);
        }
        caps = next;
        node = this.lower.attr(node, attr);
        id = node.id;
        ty = a.ty;
      }
      // Combine right to left exactly like `&&`: a false suffix clears what the prefix established.
      let [result, out] = steps.pop()!;
      while (steps.length) {
        const [h, c] = steps.pop()!;
        if (result === false) out = NO_CAPS;
        else { if (result === true) result = h; out = union(c, out); }
      }
      return succ(result === undefined ? BOOL : result ? TRUE : FALSE, out);
    });
  }

  private extension(prior: Caps, e: Extract<Core, { k: 'ext' }>, d: number): Ans {
    const f = own(EXT_FNS, e.fn);
    if (!f) {
      this.err(`undefined extension function: ${e.fn}`);
      for (const a of e.args) this.check(prior, a, d);
      return failed(null);
    }
    let bad = false;
    const ctor = own(f, 'ctor');
    if (own(f, 'variadic') ? e.args.length < f.args.length : e.args.length !== f.args.length) {
      this.err(`wrong number of arguments in extension function application. Expected ${f.args.length}, got ${e.args.length}`);
      bad = true;
    }
    if (ctor && e.bad) { this.err(`error during extension function argument validation: ${e.bad}`); bad = true; }
    if (ctor && !e.args.every((a) => a.k === 'lit')) { this.err('extension constructors may not be called with non-literal expressions'); bad = true; }
    if (bad) {
      for (const a of e.args) this.check(prior, a, d);
      return failed(f.ret);
    }
    const answers = e.args.map((a, i) => this.expect(prior, a, [f.args[Math.min(i, f.args.length - 1)]!], d));
    return answers.every((a) => a.ok) ? succ(f.ret) : failed(f.ret);
  }

  /** Strict mode: the operands of `==`, `contains`, `containsAll` and `containsAny` must have a common type. */
  private strictEquality(annotated: Ty, l: Ty | null, r: Ty | null, what: string): Ans {
    if (annotated.k === 'bool' && annotated.v !== undefined) return succ(annotated);
    if (l && r && !leastUpperBound(l, r)) {
      this.err(incompatible([l, r]));
      return failed(annotated);
    }
    return succ(annotated);
  }

  private binary(prior: Caps, e: Extract<Core, { k: 'bin' }>, d: number): Ans {
    const comparable = (t: Ty) => t.k === 'long' || (t.k === 'ext' && (t.name === 'datetime' || t.name === 'duration'));
    const saw = (want: string, got: Ty) => this.err(`unexpected type: expected ${want} but saw ${showType(got)}`);
    switch (e.op) {
      case '==': {
        const lhs = this.check(prior, e.l, d), rhs = this.check(prior, e.r, d);
        return then(lhs, (l) => then(rhs, (r) => {
          let ty = BOOL;
          // Two different entity types share no value, so the comparison is known to be false.
          if (l?.k === 'entity' && r?.k === 'entity' && l.name !== r.name) ty = FALSE;
          else {
            const equal = this.literalsEqual(e.l, e.r);
            if (equal !== undefined) ty = equal ? TRUE : FALSE;
          }
          return this.strictEquality(ty, l, r, 'both operands to a `==` expression');
        }));
      }
      case '<': case '<=':
        return then(this.check(prior, e.l, d), (l) => then(this.check(prior, e.r, d), (r) => {
          if (!l || !r) return failed(BOOL);
          if (l.k === 'never' || r.k === 'never') {
            const other = l.k === 'never' ? r : l;
            if (other.k === 'never') return failed(BOOL);
            if (comparable(other)) return succ(BOOL);
            saw('datetime, or duration, or Long', other);
            return failed(BOOL);
          }
          if (typeEquals(l, r) && comparable(l)) return succ(BOOL);
          if (l.k === 'long') saw('Long', r);
          else if (r.k === 'long') saw('Long', l);
          else if (comparable(l)) saw(showType(l), r);
          else if (comparable(r)) saw(showType(r), l);
          else { saw('datetime, or duration, or Long', l); saw('datetime, or duration, or Long', r); }
          return failed(BOOL);
        }));
      case '+': case '-': case '*':
        return then(this.expect(prior, e.l, [LONG], d), () => then(this.expect(prior, e.r, [LONG], d), () => succ(LONG)));
      case 'in': {
        const lhs = this.expect(prior, e.l, [ANY_ENTITY], d);
        const rhs = this.expect(prior, e.r, [SET_OF_ENTITIES, ANY_ENTITY], d);
        return then(lhs, (l) => then(rhs, (r) => {
          if (!lhs.ok || !rhs.ok) return failed(BOOL);
          const subject = this.entityOperand(e.l);
          const one = this.entityOperand(e.r);
          const targets = one !== undefined ? [one] : e.r.k === 'set' ? e.r.items.map((x) => this.entityOperand(x)) : [undefined];
          if (subject !== undefined && targets.every((t) => t !== undefined)) {
            // An action against literals: the schema's action hierarchy decides it exactly.
            const among = this.env.actionIn(subject, targets as (EntityLiteral | null)[]);
            if (among === 'no-action-target' || among === 'not-in') return succ(FALSE);
            if (among === 'undeclared-target') return failed(BOOL);
            if (among === 'in') return succ(TRUE);
          }
          const lt = l?.k === 'entity' ? l.name : undefined;
          const rt = r?.k === 'entity' ? r.name : r?.k === 'set' && r.of?.k === 'entity' ? r.of.name : undefined;
          return succ(lt !== undefined && rt !== undefined && !this.descendentOf(lt, rt) ? FALSE : BOOL);
        }));
      }
      case 'contains':
        return then(this.expect(prior, e.l, [ANY_SET], d), (l) => then(this.check(prior, e.r, d), (r) =>
          this.strictEquality(BOOL, l?.k === 'set' ? l.of ?? null : null, r, 'elements of the first operand and the second operand to a `contains` expression')));
      case 'containsAll': case 'containsAny':
        return then(this.expect(prior, e.l, [ANY_SET], d), (l) => then(this.expect(prior, e.r, [ANY_SET], d), (r) =>
          this.strictEquality(BOOL, l, r, 'elements of both set operands to a `containsAll` or `containsAny` expression')));
      case 'hasTag': case 'getTag':
        return then(this.expect(prior, e.l, [ANY_ENTITY], d), (l) => then(this.expect(prior, e.r, [STRING], d), () => {
          if (!l) return failed(null);
          const tags = this.tagTypes(l);
          const cap = tagCap(e.l.id, e.r.id);
          if (e.op === 'hasTag') return succ(tags.length === 0 ? FALSE : prior.has(cap) ? TRUE : BOOL, new Set([cap]));
          if (!prior.has(cap)) {
            const tag = e.r.k === 'lit' && typeof e.r.v === 'string' ? ` \`"${rustEscape(e.r.v)}"\`` : '';
            this.err(`unable to guarantee safety of access to tag${tag}${l.k === 'entity' ? ` on entity type \`${l.name}\`` : ''}`);
            return failed(null);
          }
          if (!tags.length) {
            this.err(`\`.getTag()\` is not allowed on entities of ${l.k === 'entity' ? `type \`${l.name}\`` : 'this type'} because no \`tags\` were declared on the entity type in the schema`);
            return failed(null);
          }
          const ty = this.lubOrError(tags, 'tag types for a `.getTag()` operation');
          return ty ? succ(ty) : failed(null);
        }));
    }
  }
}

function literalEquals(a: Lit, b: Lit): boolean {
  if (typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (a.k === 'long') return b.k === 'long' && a.v === b.v;
  return b.k === 'entity' && a.type === b.type && a.id === b.id;
}

// ---------------------------------------------------------------- one policy, every environment

/** The entity types a principal or resource scope admits (Cedar's `get_entity_types_satisfying_constraint`). */
function scopeTypes(s: CedarSchema, c: EntityScope): Set<string> {
  const under = (t: string) => new Set([...(s.entityTypes.get(t)?.descendants ?? []), t]);
  if (c.is) {
    if (!isActionType(c.is) && !s.entityTypes.has(c.is)) return new Set();
    return c.target ? new Set([...under(c.target.type)].filter((t) => t === c.is)) : new Set([c.is]);
  }
  if (!c.target) return new Set(s.entityTypes.keys());
  return c.op === '==' ? new Set([c.target.type]) : under(c.target.type);
}
function scopeActions(s: CedarSchema, c: ActionScope): ActionInfo[] {
  if (c.op === 'any') return [...s.actions.values()];
  const named = c.targets.map((t) => s.actions.get(actionUid(t.type, t.id)));
  if (c.op === '==') return named[0] ? [named[0]] : [];
  if (named.some((a) => !a)) return [];
  return named.flatMap((a) => [...[...a!.descendants].map((d) => s.actions.get(d)!), a!]);
}

function scopeExpr(l: Lowering, name: 'principal' | 'resource', c: EntityScope): Core {
  const v = l.variable(name);
  const target = () => l.bin(c.op === '==' ? '==' : 'in', v, l.entity(c.target!));
  if (c.is) return c.target ? l.and(l.is(v, c.is), target()) : l.is(v, c.is);
  return c.target ? target() : l.lit(true);
}
function actionExpr(l: Lowering, c: ActionScope): Core {
  if (c.op === 'any') return l.lit(true);
  const v = l.variable('action');
  if (c.op === '==') return l.bin('==', v, l.entity(c.targets[0]!));
  return l.bin('in', v, c.targets.length === 1 ? l.entity(c.targets[0]!) : l.set(c.targets.map((t) => l.entity(t))));
}

/**
 * The actions the reference's lowering adds the leaves of a rule with this
 * scope to (`cedarify/schema_augment.rs`, `scope_target_actions`): the action
 * of `==`, every action of an unconstrained scope, and for `in` each listed
 * action with the members its own walk of the schema finds.
 *
 * That walk reads the schema as written, before Cedar resolves a name, and it
 * reads a parent written without a namespace (`g`, `"g"`, `Action::"g"`) as an
 * action of the child's own namespace. Cedar resolves such a parent to the
 * empty namespace when the child's namespace declares no action of that id, so
 * a member of a group in the empty namespace that is declared in another
 * namespace is missed: its context never gets the leaf, and Cedar then reports
 * the leaf's attribute as not found on it. This is the walk as the reference
 * writes it, so that the same policy sets are refused.
 */
export function graftTargets(s: CedarSchema, c: ActionScope): Set<string> {
  // A schema that was not parsed from text has only Cedar's own hierarchy, which misses nothing.
  if (!s.written) return new Set(scopeActions(s, c).filter(appliable).map((a) => a.uid));
  const uid = (ns: string, id: string) => actionUid(ns ? `${ns}::Action` : 'Action', id);
  const out = new Set<string>();
  if (c.op === 'any') for (const a of s.actions.values()) out.add(a.uid);
  else {
    // An action is keyed by its namespace and id, whatever the last segment of its type.
    const named = c.targets.map((t) => ({ ns: t.type.split('::').slice(0, -1).join('::'), id: t.id }));
    const todo = c.op === '==' ? [] : [...named];
    for (const a of c.op === '==' ? named.slice(0, 1) : named) out.add(uid(a.ns, a.id));
    const members = writtenMembers(s.written);
    while (todo.length) {
      const parent = todo.pop()!;
      for (const child of members.get(memberKey(parent.ns, parent.id)) ?? []) {
        const u = uid(child.ns, child.id);
        if (!out.has(u)) { out.add(u); todo.push(child); }
      }
    }
  }
  // An action that is declared but applies to nothing (a group) is not a target; one that is not declared stays, to be reported.
  for (const u of out) { const a = s.actions.get(u); if (a && !appliable(a)) out.delete(u); }
  return out;
}
const appliable = (a: ActionInfo): boolean => a.principals.length > 0 && a.resources.length > 0;
const memberKey = (ns: string, id: string): string => `${ns}\0${id}`;
type Members = Map<string, { ns: string; id: string }[]>;
const membersOf = new WeakMap<WrittenSchema, Members>();
/** Parent (namespace, id) -> the actions that name it in their `in` list, the parent's namespace read as the reference reads it. */
function writtenMembers(written: WrittenSchema): Members {
  let out = membersOf.get(written);
  if (out) return out;
  membersOf.set(written, (out = new Map()));
  for (const child of written.actions) {
    for (const m of child.parents) {
      const ns = m.type && m.type.length > 1 ? m.type.slice(0, -1).join('::') : child.ns;
      const key = memberKey(ns, m.id);
      const list = out.get(key);
      if (list) list.push(child); else out.set(key, [child]);
    }
  }
  return out;
}

/**
 * The reference refuses a schema in which the context of any action declares
 * the name of one of the policy set's temporal leaves, whatever its type
 * (`schema_augment.rs`, `reject_declared_leaf_names`): on an action the leaf
 * is added to, its value would replace the attribute, and on any action a
 * request could supply a value under the leaf's name.
 */
function declaredLeafName(s: CedarSchema, leaves: string[]): string | undefined {
  if (!leaves.length) return undefined;
  const namespace = (a: ActionInfo) => a.type.split('::').slice(0, -1).join('::');
  const actions = [...s.actions.values()].sort((a, b) => {
    const m = namespace(a), n = namespace(b);
    return (m === n ? 0 : !m ? -1 : !n ? 1 : compareNames(m, n)) || str(a.id, b.id);
  });
  // Asked of each attribute, not of each leaf: a set has a leaf for every temporal rule, a context a handful of attributes.
  const names = new Set(leaves);
  const declares = (attrs: Map<string, Attr>): boolean => {
    for (const name of attrs.keys()) if (names.has(name)) return true;
    return false;
  };
  for (const a of actions) {
    if (a.context.k !== 'record' || !declares(a.context.attrs)) continue;
    const attrs = a.context.attrs;
    const leaf = leaves.find((name) => attrs.has(name));
    if (leaf !== undefined) {
      return `schema augmentation failed: action \`${rustEscape(a.id, true)}\` declares a context attribute \`${leaf}\`, a name lowering reserves for the value of a temporal leaf; rename the attribute`;
    }
  }
  return undefined;
}

/**
 * Type check every policy against the schema. Returns what Cedar's validator,
 * as the Dogwood reference applies it, would report as errors; an empty list
 * means the policy set is accepted. `policies` is the whole policy set: the
 * names of its leaves and the actions they are added to depend on all of it.
 */
export function typecheckPolicies(policies: Policy[], schema: CedarSchema, options: TypecheckOptions = {}): TypeFinding[] {
  const out: TypeFinding[] = [];
  // Lowering adds each leaf's value to the context, so a set with leaves may not read the context whole.
  const hasLeaves = policies.some((p) => p.conditions.some((c) => containsLeaf(c.expr)));

  // Every rule is lowered before the schema is looked at again, as in the reference.
  const lowered = policies.map((p, index): { lower: Lowering; body: Core | undefined; error: string | undefined } => {
    const lower = new Lowering(options, `policy_${index}`);
    try {
      // Clauses are conjoined as a balanced tree in clause order, as the reference lowers them.
      let level = p.conditions.map((c) => (c.unless ? lower.not(lower.expr(c.expr)) : lower.expr(c.expr)));
      while (level.length > 1) {
        const next: Core[] = [];
        for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? lower.and(level[i]!, level[i + 1]!) : level[i]!);
        level = next;
      }
      return { lower, body: level.at(0) ?? lower.lit(true), error: undefined };
    } catch (e) {
      if (!(e instanceof DogwoodError) || e instanceof EngineLimitError) throw e;
      return { lower, body: undefined, error: e.message };
    }
  });
  // Where lowering succeeds, the reference next adds the leaves to the schema, and stops if a context already has one's name.
  if (lowered.every((l) => l.error === undefined && !l.lower.syntax.length)) {
    const declared = declaredLeafName(schema, lowered.flatMap((l) => l.lower.temporal));
    if (declared !== undefined) return [{ policy: -1, kind: 'schema', message: declared }];
  }
  const every = checksEveryEnvironment();
  // One set for each scope as written: a thousand rules on every action share the one set of every action.
  const targetsOf = new Map<string, ReadonlySet<string>>();
  const targets = (c: ActionScope): ReadonlySet<string> => {
    const key = c.op === 'any' ? '' : c.op + JSON.stringify(c.targets.map((t) => [t.type, t.id]));
    let found = every ? undefined : targetsOf.get(key);
    if (!found) targetsOf.set(key, (found = graftTargets(schema, c)));
    return found;
  };
  // The provider values are one record, added to every action some rule with a provider leaf reaches.
  const provider = new Set<string>();
  const added = new Set<ReadonlySet<string>>();
  policies.forEach((p, index) => {
    if (!lowered[index]!.lower.provider) return;
    const reached = targets(p.action);
    if (added.has(reached)) return;
    added.add(reached);
    for (const u of reached) provider.add(u);
  });

  const space = new EnvSpace(schema, provider);
  const count = { policies: 0, environments: space.size, classChecks: 0, everyEnvironment: 0, diverged: 0 };
  const NO_TARGETS: ReadonlySet<string> = new Set<string>();
  /** Does a scope with these three parts have an action it applies to? One answer for each scope as written. */
  const applicable = new Map<string, boolean>();

  policies.forEach((p, index) => {
    const found = new Map<string, TypeFinding['kind']>();
    const report = (m: string, kind: TypeFinding['kind'] = 'type') => { if (!found.has(m)) found.set(m, kind); };
    const { lower, body, error } = lowered[index]!;
    try {
      if (body === undefined) throw new DogwoodError(error!);
      for (const m of lower.syntax) report(m, 'syntax');
      if (lower.hoistedAttr) report(`the rule reads the request context attribute \`${lower.hoistedAttr}\`, a name reserved for the value of a temporal or provider leaf`, 'context');
      if (lower.wholeContext && hasLeaves) report('the rule reads the request context whole, not through one of its attributes, in a policy set with temporal or provider leaves', 'context');
      const condition = lower.and(scopeExpr(lower, 'principal', p.principal), lower.and(actionExpr(lower, p.action), lower.and(scopeExpr(lower, 'resource', p.resource), body)));

      for (const t of new Set(lower.isTypes)) {
        if (!isActionType(t) && !schema.entityTypes.has(t)) report(`unrecognized entity type \`${t}\``);
      }
      for (const u of lower.uids) {
        const name = actionUid(u.type, u.id);
        if (isActionType(u.type)) { if (!schema.actions.has(name)) report(`unrecognized action \`${name}\``); continue; }
        const type = schema.entityTypes.get(u.type);
        if (!type) report(`unrecognized entity type \`${u.type}\``);
        else if (type.enum && !type.enum.includes(u.id)) report(`entity \`${name}\` is of an enumerated entity type, but \`${JSON.stringify(u.id)}\` is not declared as a valid eid`);
      }

      // What the answer depends on: the types each entity scope admits (not the entity it names) and the actions the action scope names.
      const scope = JSON.stringify([scopeKey(p.principal), scopeKey(p.resource), p.action.op === 'any' ? 0 : [p.action.op, p.action.targets.map((t) => [t.type, t.id])]]);
      let applies = every ? undefined : applicable.get(scope);
      if (applies === undefined) {
        const principals = scopeTypes(schema, p.principal), resources = scopeTypes(schema, p.resource);
        applies = scopeActions(schema, p.action).some((a) => a.principals.some((t) => principals.has(t)) && a.resources.some((t) => resources.has(t)));
        applicable.set(scope, applies);
      }
      if (!applies) report('unable to find an applicable action given the policy scope constraints', 'promoted');

      const grafted: Grafted = { temporal: lower.temporal.length ? targets(p.action) : NO_TARGETS, provider };
      count.policies++;
      /** The policy in every environment, in Cedar's order: the definition, and the only pass that reports a finding. */
      const inEveryEnvironment = (): boolean => {
        count.everyEnvironment++;
        let impossible = true;
        const env = new OneEnv(space, grafted);
        for (env.env = 0; env.env < space.size; env.env++) {
          const checker = new EnvChecker(space, env, lower);
          const answer = checker.expect(NO_CAPS, condition, [BOOL], 0);
          for (const m of checker.errors) report(m);
          if (!isFalse(answer.ty)) impossible = false;
        }
        return impossible;
      };
      /**
       * The policy once for each class of environments its check cannot tell apart. Undefined when that
       * does not settle it: a check had a finding (whose text names its action), threw, or did not stand
       * for its class. Nothing is reported from here.
       */
      const inEveryClass = (): boolean | undefined => {
        let impossible = true;
        const work = space.start();
        while (work.length) {
          const env = new ClassReader(space, grafted, work.pop()!, work);
          const checker = new EnvChecker(space, env, lower);
          count.classChecks++;
          let answer: Ans;
          try {
            answer = checker.expect(NO_CAPS, condition, [BOOL], 0);
          } catch (e) {
            // Whatever the first environment to throw reports before it does is for the pass over every environment to say.
            if (!(e instanceof DogwoodError) || e instanceof EngineLimitError) throw e;
            return undefined;
          }
          if (checker.errors.length) return undefined;
          if (env.unshared || !env.retraced) { count.diverged++; return undefined; }
          if (!isFalse(answer.ty)) impossible = false;
        }
        return impossible;
      };
      const impossible = (every ? undefined : inEveryClass()) ?? inEveryEnvironment();
      if (impossible) report('policy is impossible: the policy expression evaluates to false for all valid requests', 'promoted');
    } catch (e) {
      // A limit of ours is no finding about one policy: the set is refused for it, once.
      if (!(e instanceof DogwoodError) || e instanceof EngineLimitError) throw e;
      report(e.message, 'syntax');
    }
    for (const [message, kind] of found) out.push({ policy: index, kind, message });
  });

  // The formal specification requires every ancestor of an entity type to be a standard one.
  for (const t of [...schema.entityTypes.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (t.enum && t.descendants.size) out.push({ policy: -1, kind: 'schema', message: `the enumerated entity type \`${t.name}\` is an ancestor of ${[...t.descendants].sort().map((d) => `\`${d}\``).join(', ')}; every ancestor of an entity type must be a standard entity type` });
  }
  typecheckObserver()?.(count);
  return out;
}
/** What `scopeTypes` reads of a principal or resource scope. */
const scopeKey = (c: EntityScope): (string | undefined)[] => [c.is, c.op, c.target === undefined ? undefined : c.target.type];

function containsLeaf(e: Expr): boolean {
  const todo: unknown[] = [e];
  // Macro expansion can share a subtree between several parents; visit each node once.
  const seen = new Set<unknown>();
  while (todo.length) {
    const x = todo.pop();
    if (!x || typeof x !== 'object' || seen.has(x)) continue;
    seen.add(x);
    // A loop, not an argument spread: a set literal may have a million elements.
    if (Array.isArray(x)) { for (const y of x) todo.push(y); continue; }
    const t = own(x as { t?: string }, 't');
    if (t === 'temporal' || t === 'provider' || t === 'pcall') return true;
    if (t !== undefined) for (const y of Object.values(x)) todo.push(y);
  }
  return false;
}

/** A finding as one line of a diagnostic: the reference numbers policies `policy_0`, `policy_1`, ... in source order. */
export const describeFinding = (f: TypeFinding): string => (f.policy < 0 ? `schema: ${f.message}` : `for policy \`policy_${f.policy}\`, ${f.message}`);

/** What `assertWellTyped` throws: a `DogwoodError` that keeps the findings apart. */
export class TypecheckError extends DogwoodError {
  findings: TypeFinding[];
  constructor(findings: TypeFinding[]) {
    super(findings.map(describeFinding).join('\n'));
    this.findings = findings;
  }
}

/** Throws a `TypecheckError` naming every finding, or returns when the policy set type checks. */
export function assertWellTyped(policies: Policy[], schema: CedarSchema, options: TypecheckOptions = {}): void {
  const found = typecheckPolicies(policies, schema, options);
  if (found.length) throw new TypecheckError(found);
}
