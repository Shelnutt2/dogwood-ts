import type { Budget } from './budget.ts';
import type { Value } from './values.ts';

export type Expr =
  /** `ext` is the source form (`[constructor, argument]`) of a folded extension literal such as `decimal("1.0")`. */
  | { t: 'lit'; v: Value; ext?: [string, string] }
  | { t: 'var'; name: 'principal' | 'action' | 'resource' | 'context' }
  | { t: 'slot'; name: string }
  | { t: 'or' | 'and'; l: Expr; r: Expr }
  | { t: 'not' | 'neg'; e: Expr }
  | { t: 'bin'; op: string; l: Expr; r: Expr }
  | { t: 'attr'; e: Expr; name: string }
  | { t: 'has'; e: Expr; path: string[] }
  /** `pattern` and `stars` (offsets of literal `\\*`) are the source pattern, kept for the type checker. */
  | { t: 'like'; e: Expr; matches: (s: string, budget?: Budget) => boolean; pattern: string; stars: number[] }
  | { t: 'is'; e: Expr; type: string; in: Expr | undefined }
  | { t: 'if'; c: Expr; a: Expr; b: Expr }
  | { t: 'set'; items: Expr[] }
  | { t: 'record'; fields: [string, Expr][] }
  | { t: 'method'; e: Expr; name: string; args: Expr[] }
  | { t: 'call'; name: string; args: Expr[] }
  /** An extension constructor whose argument is not a valid literal; evaluated (and may fail) at run time, as in Cedar. */
  | { t: 'ext'; name: string; args: Expr[] }
  /** `Ns::Fn(args)` as parsed: an information-provider call whose arguments are still expressions. */
  | { t: 'pcall'; name: string; args: Expr[] }
  /** A provider call with its output-method chain, after `resolveProviders` (see providers.ts). */
  | { t: 'provider'; call: ProviderCall }
  | { t: 'temporal'; cond: Cond };

/** A provider argument: read off the request before Cedar runs, so only these forms are allowed. */
export type ProviderArgExpr =
  | { a: 'path'; root: 'context' | 'principal' | 'resource'; path: string[] }
  | { a: 'lit'; v: Value }
  | { a: 'set'; items: ProviderArgExpr[] };
export interface ProviderCall {
  /** The declared name, e.g. `Strings::Matches`. */
  name: string;
  args: ProviderArgExpr[];
  /** Output methods applied to the provider's value, in call order. */
  methods: { name: string; args: ProviderArgExpr[] }[];
}

export type Window = { seconds: number } | { param: string };
/** A `?x` or `$x` sigil, or none. Always present (as `undefined` when there is none): no optional member is left for a prototype to answer. */
export type Sigil = '?' | '$' | undefined;
export type Binder = { name: string; sigil: Sigil; type: string };

export type Term =
  | { t: 'lit'; v: Value }
  | { t: 'context'; path: string[] }
  | { t: 'scope'; root: 'principal' | 'resource'; path: string[] }
  | { t: 'var'; name: string }
  | { t: 'wild' }
  | { t: 'param' | 'binderref'; name: string }
  | { t: 'array'; items: Term[] }
  | { t: 'arith'; op: '+' | '-' | '*'; l: Term; r: Term }
  | { t: 'count'; for: Binder[]; body: Cond }
  | { t: 'sum'; v: { name: string; sigil: Sigil }; for: Binder[]; body: Cond }
  | { t: 'aggcall'; name: string; args: MacroArg[] };

export type NamedArg = { path: string[]; value: Term };

export type Cond =
  | { c: 'and'; l: Cond; r: Cond }
  | { c: 'not'; e: Cond }
  | { c: 'formerly' | 'previous'; w: Window; body: Cond }
  | { c: 'since'; left: Cond; w: Window; right: Cond }
  | { c: 'pred'; ns: string; action: string; kind: string; args: NamedArg[] }
  | { c: 'cmp'; op: '==' | '!=' | '<' | '<=' | '>' | '>='; l: Term; r: Term }
  | { c: 'exists'; v: Binder; body: Cond }
  | { c: 'tp'; v: { name: string; sigil: Sigil } }
  | { c: 'call'; name: string; args: MacroArg[] }
  | { c: 'sigil'; name: string }
  | { c: 'refine'; base: Cond; args: NamedArg[] };

/** Exactly one of the three is set; the others are present and `undefined`. */
export type MacroArg = { window: Window | undefined; cond: Cond | undefined; term: Term | undefined };

export type ActionScope =
  | { op: 'any' }
  | { op: '==' | 'in'; targets: { type: string; id: string }[] };
/** Every member is always present (`undefined` where the scope does not constrain): a scope is never read through its prototype. */
export type EntityScope = {
  is: string | undefined;
  op: '==' | 'in' | undefined;
  target: { type: string; id: string } | undefined;
};

export interface Policy {
  annotations: Record<string, string>;
  effect: 'permit' | 'forbid';
  principal: EntityScope;
  action: ActionScope;
  resource: EntityScope;
  conditions: { unless: boolean; expr: Expr }[];
}
export interface Macro { dialect: 'cedar' | 'temporal'; name: string; params: string[]; cond: Cond | undefined; expr: Expr | undefined }
export interface PolicyFile { macros: Macro[]; policies: Policy[] }
