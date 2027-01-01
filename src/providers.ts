/**
 * Information providers: `Ns::Fn(args)` calls in Cedar conditions whose values
 * come from outside the policy language.
 *
 * This file holds the declarations (`providers.json`, as the reference reads
 * it), the TypeScript implementation interface, the pass that turns parsed
 * calls into provider nodes, and evaluation. Static checks live in
 * provider-validate.ts. See docs/providers.md.
 */
import type { Expr, Policy, ProviderArgExpr, ProviderCall } from './ast.ts';
import { DogwoodError } from './lexer.ts';
import type { Schema } from './schema.ts';
import type { Event } from './trace.ts';
import { uid, type Value } from './values.ts';

const fail = (m: string): never => { throw new DogwoodError(m); };

// ---------------------------------------------------------------- declarations

/** One declared type, as `providers.json` writes it. */
export interface ParamType {
  paramType: string;
  fields: Map<string, ParamType>;
  items?: ParamType;
  required: string[];
  entityType?: string;
}
export interface MethodDecl { argumentTypes: ParamType[]; outputType: ParamType; inputType?: ParamType }
export interface ProviderDecl { argumentTypes: ParamType[]; outputType: ParamType; methods: Map<string, MethodDecl> }
export interface Declarations {
  providers: Map<string, ProviderDecl>;
  /** Enum entity types the file declares (`entityTypes`), by declared name. */
  enums: Map<string, string[]>;
}

const KNOWN_PARAM_TYPES = new Set(['string', 'integer', 'long', 'bool', 'boolean', 'decimal', 'set', 'record', 'entity']);
/** Cedar's built-in methods. A provider output method cannot have one of these names. */
export const CEDAR_METHODS = new Set('lessThan lessThanOrEqual greaterThan greaterThanOrEqual contains containsAll containsAny isEmpty hasTag getTag isIpv4 isIpv6 isLoopback isMulticast isInRange offset durationSince toDate toTime toMilliseconds toSeconds toMinutes toHours toDays'.split(' '));

type Json = null | boolean | number | string | Json[] | Map<string, Json>;

/**
 * A strict JSON reader that keeps every object key, so a key written twice is
 * seen (JSON.parse keeps the last one silently) and `__proto__` is just a key.
 */
function parseJson(text: string, onDuplicate: (key: string, path: string[]) => never): Json {
  let i = 0;
  let depth = 0;
  const bad = (what: string): never => fail(`providers.json: ${what} at offset ${i}`);
  const ws = () => { while (i < text.length && ' \t\n\r'.includes(text[i]!)) i++; };
  const string = (): string => {
    i++;
    let out = '';
    for (;;) {
      const ch = text[i++];
      if (ch === undefined) return bad('unterminated string');
      if (ch === '"') return out;
      if (ch < ' ') return bad('control character in string');
      if (ch !== '\\') { out += ch; continue; }
      const e = text[i++];
      const simple = ({ '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' } as Record<string, string>)[e ?? ''];
      if (simple !== undefined) out += simple;
      else if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i, i + 4))) { out += String.fromCharCode(parseInt(text.slice(i, i + 4), 16)); i += 4; }
      else return bad('invalid escape');
    }
  };
  const value = (path: string[]): Json => {
    ws();
    const ch = text[i];
    if (ch === '"') return string();
    if (ch === '{' || ch === '[') {
      if (++depth > 64) bad('nesting is too deep');
      i++;
      let out: Json;
      if (ch === '[') {
        const items: Json[] = [];
        for (ws(); text[i] !== ']'; ws()) {
          if (items.length) { if (text[i] !== ',') bad('expected `,` or `]`'); i++; }
          items.push(value(path));
        }
        out = items;
      } else {
        const map = new Map<string, Json>();
        for (ws(); text[i] !== '}'; ws()) {
          if (map.size) { if (text[i] !== ',') bad('expected `,` or `}`'); i++; ws(); }
          if (text[i] !== '"') bad('expected a string key');
          const key = string();
          ws();
          if (text[i] !== ':') bad('expected `:`');
          i++;
          if (map.has(key)) onDuplicate(key, path);
          map.set(key, value([...path, key]));
        }
        out = map;
      }
      i++;
      depth--;
      return out;
    }
    const m = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i, i + 64));
    if (!m) return bad('expected a value');
    i += m[0].length;
    return m[0] === 'true' ? true : m[0] === 'false' ? false : m[0] === 'null' ? null : Number(m[0]);
  };
  const out = value([]);
  ws();
  if (i < text.length) bad('trailing characters');
  return out;
}

/** A JS value as the same tree `parseJson` builds. Only plain data is accepted. */
function fromObject(x: unknown, depth = 0): Json {
  if (depth > 64) fail('providers.json: nesting is too deep');
  if (x === null || typeof x === 'boolean' || typeof x === 'number' || typeof x === 'string') return x;
  if (Array.isArray(x)) return x.map((y) => fromObject(y, depth + 1));
  if (typeof x === 'object') {
    const proto: unknown = Object.getPrototypeOf(x);
    if (proto !== Object.prototype && proto !== null) fail('providers.json: declarations must be plain JSON data');
    return new Map(Object.entries(x as Record<string, unknown>).map(([k, v]) => [k, fromObject(v, depth + 1)]));
  }
  return fail('providers.json: declarations must be plain JSON data');
}

/** How serde names an unexpected value; the corpus's expected diagnostics use these words. */
function unexpected(x: Json | undefined): string {
  if (x === null || x === undefined) return 'null';
  if (typeof x === 'string') return `string ${JSON.stringify(x)}`;
  if (typeof x === 'number') return Number.isInteger(x) ? `integer \`${x}\`` : `floating point \`${x}\``;
  if (typeof x === 'boolean') return `boolean \`${x}\``;
  return Array.isArray(x) ? 'sequence' : 'map';
}
const shape = (m: string): never => fail(`providers.json: ${m}`);
const asMap = (x: Json | undefined, what = 'a map'): Map<string, Json> => (x instanceof Map ? x : shape(`invalid type: ${unexpected(x)}, expected ${what}`));
const asList = (x: Json | undefined): Json[] => (Array.isArray(x) ? x : shape(`invalid type: ${unexpected(x)}, expected a sequence`));
const asString = (x: Json | undefined): string => (typeof x === 'string' ? x : shape(`invalid type: ${unexpected(x)}, expected a string`));
const required = (m: Map<string, Json>, key: string): Json => (m.has(key) ? m.get(key)! : shape(`missing field \`${key}\``));

function paramType(x: Json | undefined): ParamType {
  const m = asMap(x, 'struct ParamType');
  const fields = new Map<string, ParamType>();
  if (m.has('fields')) for (const [k, v] of asMap(m.get('fields'))) fields.set(k, paramType(v));
  const items = m.get('items');
  const entityType = m.get('entityType');
  return {
    paramType: asString(required(m, 'paramType')),
    fields,
    ...(items !== undefined && items !== null ? { items: paramType(items) } : {}),
    required: m.has('required') ? asList(m.get('required')).map(asString) : [],
    ...(entityType !== undefined && entityType !== null ? { entityType: asString(entityType) } : {}),
  };
}
const paramTypes = (x: Json | undefined): ParamType[] => (x === undefined ? [] : asList(x).map(paramType));

/**
 * Read provider declarations: JSON text in the reference's `providers.json`
 * format, or the same data as a plain object. Throws on anything malformed.
 */
export function parseDeclarations(input: string | object): Declarations {
  const json = typeof input === 'string'
    ? parseJson(input.replace(/^\uFEFF/, ''), (key, path) =>
      shape(path.length === 1 && path[0] === 'entityTypes' ? `entity type \`${key}\` is declared more than once` : `key \`${key}\` is written more than once`))
    : fromObject(input);
  const top = asMap(json, 'struct ProviderDeclarations');
  const decls: Declarations = { providers: new Map(), enums: new Map() };
  for (const [name, x] of top.has('entityTypes') ? asMap(top.get('entityTypes'), 'a map of entity type declarations') : []) {
    const m = asMap(x, 'struct EntityTypeDecl');
    for (const k of m.keys()) if (k !== 'enum' && k !== 'annotations') shape(`unknown field \`${k}\`, expected \`enum\` or \`annotations\``);
    if (m.has('annotations')) for (const v of asMap(m.get('annotations')).values()) asString(v);
    decls.enums.set(name, asList(required(m, 'enum')).map(asString));
  }
  for (const [name, x] of top.has('availableProviders') ? asMap(top.get('availableProviders')) : []) {
    const m = asMap(x, 'struct ProviderDecl');
    const methods = new Map<string, MethodDecl>();
    for (const [method, y] of m.has('availableMethods') ? asMap(m.get('availableMethods')) : []) {
      const d = asMap(y, 'struct MethodDecl');
      const input = d.get('inputType');
      methods.set(method, {
        argumentTypes: paramTypes(d.get('argumentTypes')),
        outputType: paramType(required(d, 'outputType')),
        ...(input !== undefined && input !== null ? { inputType: paramType(input) } : {}),
      });
    }
    // The reference's Rhai implementation is described here; it is read for shape only and never run.
    const impl = m.get('implementation');
    if (impl !== undefined && impl !== null) {
      const d = asMap(impl, 'internally tagged enum Implementation');
      const kind = asString(required(d, 'kind'));
      if (kind !== 'rhai') shape(`unknown variant \`${kind}\`, expected \`rhai\``);
      for (const k of ['script', 'scriptFile']) if (d.get(k) !== undefined && d.get(k) !== null) asString(d.get(k));
    }
    decls.providers.set(name, { argumentTypes: paramTypes(m.get('argumentTypes')), outputType: paramType(required(m, 'outputType')), methods });
  }
  checkDeclarations(decls);
  return decls;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED = new Set(['true', 'false', 'if', 'then', 'else', 'in', 'is', 'like', 'has', '__cedar']);
/** The namespace of a valid, fully qualified entity type name, or an error in the reference's words. */
function entityTypeNamespace(name: string): { ns: string } | { error: string } {
  const parts = name.split('::');
  if (parts.includes('__cedar')) return { error: `\`${name}\` uses the reserved \`__cedar\` namespace` };
  if (!parts.every((p) => IDENT.test(p) && !RESERVED.has(p))) return { error: `\`${name}\` is not a valid Cedar entity type name` };
  if (parts.length < 2) return { error: `\`${name}\` must be fully qualified (\`Ns::Type\`)` };
  return { ns: parts.slice(0, -1).join('::') };
}
/** The name a provider enum is exported under, inside the home namespace. */
export const exportedEnumBasename = (declared: string) => declared.replaceAll('::', '_');

export function mentionsEntity(t: ParamType): boolean {
  return t.paramType === 'entity' || t.entityType !== undefined || (t.items !== undefined && mentionsEntity(t.items)) || [...t.fields.values()].some(mentionsEntity);
}
const byName = <T>(m: Map<string, T>): [string, T][] => [...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/** The reference's `ProviderDeclarations::check`: every problem is reported, in its words. */
function checkDeclarations(d: Declarations): void {
  const errors: string[] = [];
  const namespaces = new Set([...d.providers.keys()].filter((k) => k.includes('::')).map((k) => k.slice(0, k.lastIndexOf('::'))));
  for (const [name, values] of byName(d.enums)) {
    const ns = entityTypeNamespace(name);
    if ('error' in ns) errors.push(`entityTypes: ${ns.error}`);
    else if (!namespaces.has(ns.ns)) errors.push(`entityTypes: entity type \`${name}\` is not in a provider namespace declared by this file`);
    if (!values.length) errors.push(`entityTypes: enum \`${name}\` has no values`);
    const seen = new Set<string>();
    for (const v of values) {
      if (seen.has(v)) errors.push(`entityTypes: enum \`${name}\` lists \`${v}\` more than once`);
      seen.add(v);
    }
  }
  const exported = new Map<string, string[]>();
  for (const [name] of byName(d.enums)) exported.set(exportedEnumBasename(name), [...(exported.get(exportedEnumBasename(name)) ?? []), name]);
  for (const [as, names] of byName(exported)) {
    if (names.length > 1) errors.push(`entityTypes: \`${names.join('`, `')}\` are all exported as \`${as}\`; rename all but one`);
  }
  // An output may only name an enum this file declares; an argument may also name one of the application's.
  const check = (t: ParamType, at: string, output: boolean): void => {
    if (!KNOWN_PARAM_TYPES.has(t.paramType)) {
      // Deprecated in the reference: an unknown kind is typed String, unless that could hide an enum.
      if (mentionsEntity(t)) errors.push(`${at}: unknown paramType \`${t.paramType}\``);
      return;
    }
    if (t.paramType === 'entity') {
      if (t.fields.size) errors.push(`${at}: \`entity\` paramType does not take \`fields\``);
      if (t.items) errors.push(`${at}: \`entity\` paramType does not take \`items\``);
      if (t.required.length) errors.push(`${at}: \`entity\` paramType does not take \`required\``);
      if (t.entityType === undefined) errors.push(`${at}: \`entity\` paramType requires \`entityType\``);
      else {
        const ns = entityTypeNamespace(t.entityType);
        if ('error' in ns) errors.push(`${at}: entityType ${ns.error}`);
        else if (output && !d.enums.has(t.entityType)) errors.push(`${at}: \`${t.entityType}\` is not declared in \`entityTypes\``);
      }
      return;
    }
    if (t.entityType !== undefined) errors.push(`${at}: \`entityType\` is only valid with \`paramType: "entity"\``);
    if (t.items) check(t.items, `${at}.items`, output);
    for (const [name, f] of byName(t.fields)) check(f, `${at}.${name}`, output);
  };
  for (const [key, decl] of byName(d.providers)) {
    const at = `provider \`${key}\``;
    decl.argumentTypes.forEach((a, i) => check(a, `${at} argumentTypes[${i}]`, false));
    check(decl.outputType, `${at} outputType`, true);
    for (const [method, m] of byName(decl.methods)) {
      const mat = `${at} method \`${method}\``;
      m.argumentTypes.forEach((a, i) => check(a, `${mat} argumentTypes[${i}]`, false));
      if (m.inputType) check(m.inputType, `${mat} inputType`, false);
      check(m.outputType, `${mat} outputType`, true);
    }
  }
  if (errors.length) fail(`providers.json: ${errors.join('\n')}`);
}

/** Entity type names the types of one call mention: the provider's, and those of the methods it chains. */
export function referencedEntityTypes(decl: ProviderDecl, methods: string[]): string[] {
  const out = new Set<string>();
  const collect = (t: ParamType) => {
    if (t.entityType !== undefined) out.add(t.entityType);
    if (t.items) collect(t.items);
    for (const f of t.fields.values()) collect(f);
  };
  [...decl.argumentTypes, decl.outputType].forEach(collect);
  for (const name of methods) {
    const m = decl.methods.get(name);
    if (m) [...m.argumentTypes, ...(m.inputType ? [m.inputType] : []), m.outputType].forEach(collect);
  }
  return [...out].sort();
}

/** `paramType`s the reference does not know, which it types `String` with a deprecation warning. */
export function fallbackWarnings(key: string, decl: ProviderDecl, methods: string[]): string[] {
  const out: string[] = [];
  const walk = (t: ParamType, at: string): void => {
    if (!KNOWN_PARAM_TYPES.has(t.paramType)) {
      out.push(`${at}: unknown paramType \`${t.paramType}\` does not match a known paramType; falling back to String (deprecated: an unknown paramType becomes an error in the next major version)`);
      return;
    }
    if (t.items) walk(t.items, `${at}.items`);
    for (const [name, f] of byName(t.fields)) walk(f, `${at}.${name}`);
  };
  const at = `provider \`${key}\``;
  decl.argumentTypes.forEach((a, i) => walk(a, `${at} argumentTypes[${i}]`));
  walk(decl.outputType, `${at} outputType`);
  for (const name of methods) {
    const m = decl.methods.get(name);
    if (!m) continue;
    const mat = `${at} method \`${name}\``;
    m.argumentTypes.forEach((a, i) => walk(a, `${mat} argumentTypes[${i}]`));
    if (m.inputType) walk(m.inputType, `${mat} inputType`);
    walk(m.outputType, `${mat} outputType`);
  }
  return out;
}

// ---------------------------------------------------------------- the implementation interface

/**
 * Data crossing the provider boundary, typed by the declarations:
 *
 * | declared `paramType`  | JavaScript                                              |
 * | --------------------- | ------------------------------------------------------- |
 * | `string`              | `string`                                                |
 * | `integer` / `long`    | `bigint` (an output may also be a safe-integer `number`)|
 * | `bool` / `boolean`    | `boolean`                                               |
 * | `decimal`             | a Cedar decimal: `decimal("0.25")` from this package    |
 * | `set`                 | an array                                                |
 * | `record`              | a plain object                                          |
 * | `entity` (an enum)    | the enum value's id, a `string`                         |
 *
 * `null` is "no value": an argument whose path is absent on this request.
 */
export type ProviderData = null | boolean | string | bigint | number | ProviderDecimal | readonly ProviderData[] | { readonly [key: string]: ProviderData };
/** A Cedar decimal, as `extension('decimal', text)` and `decimal(text)` build it: `v` is the value times 10^4. */
export type ProviderDecimal = { readonly k: 'decimal'; readonly v: bigint };

export interface ProviderCallInfo {
  /** The declared provider, e.g. `Risk::Score`. */
  provider: string;
  /** The output method being run, when this is one. */
  method?: string;
  /** Aborted when the call's time budget runs out. Pass it to `fetch`. */
  signal: AbortSignal;
  timeoutMs: number;
}
/** A provider: a pure function of its arguments. May return a promise (then use `Engine.processAsync`). */
export type ProviderFunction = (args: readonly ProviderData[], info: ProviderCallInfo) => ProviderData | Promise<ProviderData>;
/** An output method: gets the value of the stage before it, then its own arguments. */
export type ProviderMethod = (input: ProviderData, args: readonly ProviderData[], info: ProviderCallInfo) => ProviderData | Promise<ProviderData>;
export interface ProviderImplementation {
  evaluate: ProviderFunction;
  /** One function per declared output method the policies call. */
  methods?: Record<string, ProviderMethod>;
  /** Time budget of each call of `evaluate` or of a method, overriding `ProviderOptions.timeoutMs`. */
  timeoutMs?: number;
}
export interface ProviderOptions {
  /** `providers.json`: the reference's format, as JSON text or as a plain object. */
  declarations: string | object;
  /** Implementations by declared name. A bare function is an implementation with no methods. */
  implementations?: Record<string, ProviderImplementation | ProviderFunction>;
  /** Time budget of one provider call in milliseconds. Default 5000. */
  timeoutMs?: number;
  /**
   * `all` (default, the reference's behaviour): every provider call in the
   * policy set runs for every decision, and any failure denies the request.
   * `reached`: a call runs only if evaluation reaches it (Cedar's
   * short-circuiting included), and a failure denies only then.
   */
  evaluation?: 'all' | 'reached';
}

export const DEFAULT_TIMEOUT_MS = 5000;
/** Bounds on a provider's output, as the reference's sandbox bounds what a script can build. */
export const MAX_STRING = 64 * 1024;
export const MAX_ITEMS = 4096;
const MAX_DEPTH = 32;

// ---------------------------------------------------------------- from parsed calls to provider nodes

const ARG_FORM = 'a provider argument must be an attribute path rooted at `context`, `principal`, or `resource`, a string / integer / bool / `decimal(…)` literal, or a set of those';

function toArg(e: Expr): ProviderArgExpr {
  switch (e.t) {
    case 'var':
    case 'attr': {
      const path: string[] = [];
      let cur: Expr = e;
      while (cur.t === 'attr') { path.unshift(cur.name); cur = cur.e; }
      if (cur.t !== 'var' || cur.name === 'action') {
        return fail('a provider argument that is an attribute access must be an attribute path rooted at `context`, `principal`, or `resource` (e.g. `context.input.x`, `principal.id`)');
      }
      return { a: 'path', root: cur.name, path };
    }
    case 'lit':
      if (typeof e.v === 'string' || typeof e.v === 'boolean' || e.v.k === 'long' || e.v.k === 'decimal') return { a: 'lit', v: e.v };
      return fail(ARG_FORM);
    case 'ext': {
      const only = e.args.length === 1 ? e.args[0]! : undefined;
      if (e.name !== 'decimal') return fail(ARG_FORM);
      if (only?.t !== 'lit' || typeof only.v !== 'string') return fail('`decimal(…)` provider argument requires a string literal, e.g. `decimal("0.5")`');
      // The parser has already made a literal of every text Cedar accepts. For one it does not, the
      // reference hands the provider the text and its specification says there is no value; neither
      // can be what the author meant, so the policy set does not load.
      return fail(`\`decimal("${escapeDebug(only.v, false)}")\` is not a decimal Cedar accepts (digits, a point, one to four digits), so it cannot be a provider argument`);
    }
    case 'set': return { a: 'set', items: e.items.map(toArg) };
    case 'neg': return fail('a provider argument is not allowed to use `-` except directly before a number, e.g. `-5`');
    default: return fail(ARG_FORM);
  }
}

/** One provider call in the policy set. */
export interface CallSite { policy: number; call: ProviderCall }

/**
 * Replace each parsed provider call, with the output methods chained on it,
 * by a `provider` node. Everything up to the last output method runs in the
 * provider's implementation; `.field`, `["key"]` and Cedar's own methods
 * after it are ordinary Cedar over the result.
 */
export function resolveProviders(policies: Policy[]): { policies: Policy[]; sites: CallSite[] } {
  const sites: CallSite[] = [];
  let policy = 0;
  const site = (call: ProviderCall): Expr => { sites.push({ policy, call }); return { t: 'provider', call }; };
  const go = (e: Expr): Expr => {
    switch (e.t) {
      case 'pcall': return site({ name: e.name, args: e.args.map(toArg), methods: [] });
      case 'method': {
        if (CEDAR_METHODS.has(e.name)) return { ...e, e: go(e.e), args: e.args.map(go) };
        // An output method: walk down to the call it is chained on.
        const chain: ({ method: Extract<Expr, { t: 'method' }> } | { field: string })[] = [];
        let cur: Expr = e;
        while ((cur.t === 'method' && !CEDAR_METHODS.has(cur.name)) || cur.t === 'attr') {
          chain.unshift(cur.t === 'method' ? { method: cur } : { field: cur.name });
          cur = cur.e;
        }
        // Not chained on a provider, so not a method of anything.
        if (cur.t !== 'pcall') return fail(`unknown method \`${e.name}\``);
        if (chain.some((x) => 'field' in x)) fail('a field or index projection may not appear before a provider method in the same chain; put projections after the method chain');
        const methods = chain.map((x) => { const m = (x as { method: Extract<Expr, { t: 'method' }> }).method; return { name: m.name, args: m.args.map(toArg) }; });
        return site({ name: cur.name, args: cur.args.map(toArg), methods });
      }
      case 'or': case 'and': return { ...e, l: go(e.l), r: go(e.r) };
      case 'not': case 'neg': return { ...e, e: go(e.e) };
      case 'bin': return { ...e, l: go(e.l), r: go(e.r) };
      case 'attr': case 'has': case 'like': return { ...e, e: go(e.e) };
      case 'is': return { ...e, e: go(e.e), ...(e.in ? { in: go(e.in) } : {}) };
      case 'if': return { ...e, c: go(e.c), a: go(e.a), b: go(e.b) };
      case 'set': return { ...e, items: e.items.map(go) };
      case 'record': return { ...e, fields: e.fields.map(([k, v]) => [k, go(v)]) };
      case 'ext': case 'call': return { ...e, args: e.args.map(go) };
      default: return e;
    }
  };
  const out = policies.map((p, i) => { policy = i; return { ...p, conditions: p.conditions.map((c) => ({ ...c, expr: go(c.expr) })) }; });
  return { policies: out, sites };
}

/** Apply `f` to every entity literal of the Cedar conditions (not of temporal ones, as in the reference). */
function mapEntityLiterals(e: Expr, f: (v: Extract<Value, { k: 'entity' }>) => Value): Expr {
  const go = (x: Expr): Expr => mapEntityLiterals(x, f);
  switch (e.t) {
    case 'lit': return typeof e.v === 'object' && e.v.k === 'entity' ? { t: 'lit', v: f(e.v) } : e;
    case 'or': case 'and': return { ...e, l: go(e.l), r: go(e.r) };
    case 'not': case 'neg': return { ...e, e: go(e.e) };
    case 'bin': return { ...e, l: go(e.l), r: go(e.r) };
    case 'attr': case 'has': case 'like': return { ...e, e: go(e.e) };
    case 'is': return { ...e, e: go(e.e), ...(e.in ? { in: go(e.in) } : {}) };
    case 'if': return { ...e, c: go(e.c), a: go(e.a), b: go(e.b) };
    case 'set': return { ...e, items: e.items.map(go) };
    case 'record': return { ...e, fields: e.fields.map(([k, v]) => [k, go(v)]) };
    case 'method': return { ...e, e: go(e.e), args: e.args.map(go) };
    case 'ext': case 'call': case 'pcall': return { ...e, args: e.args.map(go) };
    default: return e;
  }
}

// ---------------------------------------------------------------- provider enums in the schema

/** The namespace of an action uid's type: `Ns::Action::"x"` -> `Ns`; the root namespace is ''. */
export const actionNamespace = (actionUid: string): string => {
  const type = actionUid.slice(0, actionUid.indexOf('::"'));
  return type === 'Action' ? '' : type.slice(0, -'::Action'.length);
};

/**
 * Put the provider enums the calls use into the schema, each under its
 * exported name in the home namespace (the first namespace, in sorted order,
 * that declares actions), as the reference does. Returns declared name ->
 * exported name. A name that clashes with the policy schema is an error.
 */
export function exportEnums(schema: Schema, decls: Declarations, sites: CallSite[]): Map<string, string> {
  const referenced = new Set<string>();
  for (const s of sites) {
    const decl = decls.providers.get(s.call.name);
    if (decl) for (const n of referencedEntityTypes(decl, s.call.methods.map((m) => m.name))) if (decls.enums.has(n)) referenced.add(n);
  }
  const names = new Map<string, string>();
  if (!referenced.size) return names;
  const homes = [...new Set([...schema.actions.keys()].map(actionNamespace))].sort();
  if (!homes.length) fail('provider entity types: no namespace in the policy schema declares actions, so provider entity types have nowhere to go');
  const home = homes[0]!;
  const declares = (ns: string, base: string) => { const q = ns ? `${ns}::${base}` : base; return schema.types.has(q) || schema.entities.has(q); };
  const errors: string[] = [];
  for (const declared of [...referenced].sort()) {
    const base = exportedEnumBasename(declared);
    const exported = home ? `${home}::${base}` : base;
    const cut = declared.lastIndexOf('::');
    if (declares(declared.slice(0, cut), declared.slice(cut + 2))) {
      errors.push(`entity type \`${declared}\` is also declared by the policy schema, so \`${declared}::"…"\` would be ambiguous; rename one of them`);
    } else if (declares(home, base)) {
      errors.push(`entity type \`${declared}\` is exported as \`${exported}\`, which the policy schema already declares; rename the policy schema's type`);
    } else if (home && declares('', base)) {
      errors.push(`entity type \`${declared}\` is exported as \`${exported}\`, which would shadow \`${base}\` declared in the policy schema's root namespace`);
    } else names.set(declared, exported);
  }
  if (errors.length) fail(`provider entity types: ${errors.join('\n')}`);
  for (const [declared, exported] of names) {
    schema.entities.add(exported);
    schema.enums.set(exported, decls.enums.get(declared)!);
  }
  return names;
}

/** Rename literals of the used provider enums to the exported names the schema now declares. */
export function renameEnumLiterals(policies: Policy[], names: Map<string, string>): Policy[] {
  if (!names.size) return policies;
  const rename = (v: Extract<Value, { k: 'entity' }>): Value => (names.has(v.type) ? { k: 'entity', type: names.get(v.type)!, id: v.id } : v);
  return policies.map((p) => ({ ...p, conditions: p.conditions.map((c) => ({ ...c, expr: mapEntityLiterals(c.expr, rename) })) }));
}

// ---------------------------------------------------------------- evaluation

/** Everything evaluation needs, fixed at load. */
export interface ProviderSet {
  decls: Declarations;
  /** Provider enums in use: declared name -> exported name. */
  names: Map<string, string>;
  sites: CallSite[];
  implementations: Map<string, ProviderImplementation>;
  timeoutMs: number;
  mode: 'all' | 'reached';
}

export function loadImplementations(options: ProviderOptions | undefined, decls: Declarations): Map<string, ProviderImplementation> {
  const out = new Map<string, ProviderImplementation>();
  for (const [name, impl] of Object.entries(options?.implementations ?? {})) {
    const decl = decls.providers.get(name) ?? fail(`provider \`${name}\` has an implementation but is not present in the provider declarations`);
    const full: ProviderImplementation = typeof impl === 'function' ? { evaluate: impl } : impl;
    if (typeof full?.evaluate !== 'function') fail(`provider \`${name}\`: the implementation has no \`evaluate\` function`);
    for (const [method, f] of Object.entries(full.methods ?? {})) {
      if (!decl.methods.has(method)) fail(`provider \`${name}\`: the implementation has a method \`${method}\` the declarations do not declare`);
      if (typeof f !== 'function') fail(`provider \`${name}\`: the implementation of method \`${method}\` is not a function`);
    }
    if (full.timeoutMs !== undefined && !(full.timeoutMs > 0)) fail(`provider \`${name}\`: timeoutMs must be a positive number`);
    out.set(name, full);
  }
  return out;
}

/** Every provider and output method the policies call must have an implementation, or nothing could be decided. */
export function requireImplementations(set: ProviderSet): void {
  for (const { call } of set.sites) {
    const impl = set.implementations.get(call.name) ?? fail(`provider \`${call.name}\` has no implementation; register one in \`providers.implementations\``);
    for (const m of call.methods) {
      if (typeof impl.methods?.[m.name] !== 'function' || !Object.hasOwn(impl.methods, m.name)) fail(`provider \`${call.name}\`: method \`${m.name}\` has no implementation; add it to the implementation's \`methods\``);
    }
  }
}

/** Rust's `str::escape_debug`, which the reference prints ids with. */
export function escapeDebug(s: string, singleQuote = true): string {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === '\\' || ch === '"' || (ch === "'" && singleQuote)) out += `\\${ch}`;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c === 0) out += '\\0';
    else if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) out += `\\u{${c.toString(16)}}`;
    else out += ch;
  }
  return out;
}
/** A field path as the reference prints it: segments joined by `.`, with `.` and `\` in a segment escaped. */
export const joinPath = (segments: string[]) => segments.map((s) => s.replace(/[\\.]/g, '\\$&')).join('.');

/**
 * How a `context.…` argument path that is not there is read. The one place
 * this is decided; not a public option.
 *
 * `false` (in force): it is absent, as the reference's specification says
 * (`Dogwood.Spec.Provider`, `Call.resolve`).
 *
 * `true`: the reference implementation's behaviour (`resolve_field_path` in
 * its `api.rs`). Leading path segments named `context` are dropped, and when
 * the rest does not resolve, the top-level context attribute named like the
 * path's last segment is used instead: `context.input.note` reads
 * `context.note` when `input.note` is missing.
 *
 * The two give different verdicts on policy sets both accept. Which one this
 * implementation follows is the owner's decision; see docs/providers.md.
 */
export const REFERENCE_CONTEXT_FALLBACK: boolean = false;

/** An argument's value on this request; `null` when it is absent. */
export function resolveArg(arg: ProviderArgExpr, ev: Event, fallback: boolean = REFERENCE_CONTEXT_FALLBACK): Value | null | (Value | null)[] {
  switch (arg.a) {
    case 'lit': return arg.v;
    case 'set': return arg.items.map((x) => resolveArg(x, ev, fallback)) as (Value | null)[];
    case 'path': {
      let v: Value | undefined;
      let path = arg.path;
      if (arg.root === 'context') {
        if (fallback) {
          // The reference's path starts with `context` itself, so at least that segment is dropped and named last.
          while (path[0] === 'context') path = path.slice(1);
          const leaf = arg.path.at(-1) ?? 'context';
          // An empty rest resolves to nothing there, so the whole context is never the value.
          let nested: Value | undefined = path.length ? { k: 'record', fields: ev.context } : undefined;
          for (const name of path) nested = typeof nested === 'object' && nested.k === 'record' ? nested.fields.get(name) : undefined;
          return nested ?? ev.context.get(leaf) ?? null;
        }
        v = { k: 'record', fields: ev.context };
      } else {
        const e = ev[arg.root];
        if (!e) return null;
        if (!path.length) return { k: 'entity', type: e.type, id: e.id };
        // An attribute is read off the entities the request supplies; `id` is an attribute like any other.
        v = ev.entities.get(uid(e))?.attrs.get(path[0]!);
        path = path.slice(1);
      }
      for (const name of path) v = typeof v === 'object' && v.k === 'record' ? v.fields.get(name) : undefined;
      return v ?? null;
    }
  }
}
type Resolved = ReturnType<typeof resolveArg>;

class ProviderFailure extends DogwoodError {}
/** Thrown out of evaluation when it reaches a provider call whose result is still on its way. */
export class ProviderSuspend extends Error {
  pending: Promise<void>;
  constructor(pending: Promise<void>) { super('a provider call is pending'); this.pending = pending; }
}

/** An argument as the implementation receives it: frozen plain data. */
function toData(key: string, v: Resolved, declared: ParamType | undefined): ProviderData {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
  if (Array.isArray(v)) return Object.freeze(v.map((x) => toData(key, x, declared?.paramType === 'set' ? declared.items : undefined)));
  switch (v.k) {
    case 'long': return v.v;
    case 'decimal': return Object.freeze({ k: 'decimal' as const, v: v.v });
    // An enum value is its id where the declaration says `entity`; any other entity is its uid text.
    case 'entity': return declared?.paramType === 'entity' ? v.id : `${v.type}::"${escapeDebug(v.id)}"`;
    case 'set': return Object.freeze(v.items.map((x) => toData(key, x, declared?.paramType === 'set' ? declared.items : undefined)));
    case 'record': {
      const out: Record<string, ProviderData> = Object.create(null) as Record<string, ProviderData>;
      for (const [k, x] of v.fields) out[k] = toData(key, x, declared?.paramType === 'record' ? declared.fields.get(k) : undefined);
      return Object.freeze(out);
    }
    default: throw new ProviderFailure(`provider \`${key}\`: an argument is a ${v.k === 'ip' ? 'ipaddr' : v.k}, which a provider cannot receive`);
  }
}

/** An injective text for a resolved argument list: two calls share a result only if these are equal. */
function encode(v: Resolved): string {
  if (v === null) return 'n';
  if (typeof v === 'boolean') return v ? 't' : 'f';
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(encode).join(',')}]`;
  switch (v.k) {
    case 'entity': return `e${JSON.stringify([v.type, v.id])}`;
    case 'set': return `[${v.items.map(encode).join(',')}]`;
    case 'record': return `{${[...v.fields].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => `${JSON.stringify(k)}:${encode(x)}`).join(',')}}`;
    case 'ip': return `i${v.bits}:${v.v}/${v.prefix}`;
    default: return `${v.k[0] === 'd' ? v.k.slice(0, 2) : v.k[0]}${v.v}`;
  }
}

const isDecimal = (x: object): x is ProviderDecimal => {
  const keys = Object.keys(x);
  return keys.length === 2 && (x as { k?: unknown }).k === 'decimal' && typeof (x as { v?: unknown }).v === 'bigint';
};
const I64_MIN = -(2n ** 63n), I64_MAX = 2n ** 63n - 1n;

/**
 * Copy what an implementation returned into frozen plain data, refusing
 * anything that is not provider data or is over the size bounds. Nothing the
 * implementation still holds a reference to is kept.
 */
function normalize(at: string, x: unknown, depth = 0): ProviderData {
  const bad = (what: string): never => { throw new ProviderFailure(`${at} returned ${what}`); };
  if (depth > MAX_DEPTH) bad('a value nested too deeply');
  if (x === null || x === undefined) return null;
  if (typeof x === 'boolean') return x;
  if (typeof x === 'string') return x.length > MAX_STRING ? bad(`a string longer than ${MAX_STRING} characters`) : x;
  if (typeof x === 'bigint') return x < I64_MIN || x > I64_MAX ? bad('an integer outside the 64-bit range') : x;
  if (typeof x === 'number') return Number.isSafeInteger(x) ? BigInt(x) : bad('an unsupported value type (a number that is not a safe integer)');
  if (Array.isArray(x)) {
    if (x.length > MAX_ITEMS) bad(`a set of more than ${MAX_ITEMS} elements`);
    const out: ProviderData[] = [];
    // Index access, so a hole or an exotic array cannot smuggle anything past the copy.
    for (let i = 0; i < x.length; i++) {
      if (x[i] === undefined) bad('an unsupported value type (undefined in a set)');
      out.push(normalize(at, x[i], depth + 1));
    }
    return Object.freeze(out);
  }
  if (typeof x === 'object') {
    const proto: unknown = Object.getPrototypeOf(x);
    if (proto !== Object.prototype && proto !== null) bad('an unsupported value type (not a plain object)');
    if (isDecimal(x)) return x.v < I64_MIN || x.v > I64_MAX ? bad('a decimal outside the range Cedar accepts') : Object.freeze({ k: 'decimal' as const, v: x.v });
    const keys = Object.keys(x);
    if (keys.length > MAX_ITEMS) bad(`a record of more than ${MAX_ITEMS} attributes`);
    const out = Object.create(null) as Record<string, ProviderData>;
    for (const k of keys) {
      const v = (x as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = normalize(at, v, depth + 1);
    }
    return Object.freeze(out);
  }
  return bad(`an unsupported value type (${typeof x})`);
}

const isRecord = (x: ProviderData): x is { readonly [key: string]: ProviderData } => typeof x === 'object' && x !== null && !Array.isArray(x);
const kindOfData = (x: ProviderData): string =>
  x === null ? 'no value' : typeof x === 'boolean' ? 'a bool' : typeof x === 'bigint' || typeof x === 'number' ? 'an integer' : typeof x === 'string' ? 'a string'
    : Array.isArray(x) ? 'a set' : isDecimal(x as object) ? 'a decimal' : 'a record';

/**
 * The reference's `coerce_to_declared`: where a declared type names an enum,
 * the value must be one of its ids, in a value of the declared shape. Nothing
 * else is checked here, so a method receives what the stage before it returned.
 */
function checkEnums(set: ProviderSet, key: string, x: ProviderData, t: ParamType, at: string): void {
  const err = (m: string): never => { throw new ProviderFailure(`provider \`${key}\`${at}: ${m}`); };
  if (t.paramType === 'entity') {
    const name = t.entityType ?? '';
    // An application enum (an argument type) has its values in the schema; a provider enum in the declarations.
    const values = set.decls.enums.get(name) ?? err(`no declaration for entity type \`${name}\``);
    if (typeof x !== 'string') err(`expected a \`${name}\` id (a string), got ${kindOfData(x)}`);
    else if (!values.includes(x)) err(`\`${x}\` is not a member of \`${name}\``);
  } else if (t.paramType === 'set') {
    if (Array.isArray(x) && t.items) x.forEach((item, i) => checkEnums(set, key, item as ProviderData, t.items!, `${at}[${i}]`));
    else if (!Array.isArray(x) && mentionsEntity(t)) err(`expected a set, got ${kindOfData(x)}`);
  } else if (t.paramType === 'record') {
    if (!isRecord(x) || isDecimal(x)) { if (mentionsEntity(t)) err(`expected a record, got ${kindOfData(x)}`); return; }
    for (const [name, ft] of byName(t.fields)) {
      const v = Object.hasOwn(x, name) ? x[name]! : undefined;
      if (v === undefined) { if (mentionsEntity(ft) && t.required.includes(name)) err(`missing required field \`${name}\``); } else checkEnums(set, key, v, ft, `${at}.${name}`);
    }
  }
}

/** A declared type as the reference prints it in a nonconformance message. */
export function renderParam(t: ParamType, names: Map<string, string>): string {
  switch (t.paramType) {
    case 'integer': case 'long': return 'Long';
    case 'bool': case 'boolean': return 'Bool';
    case 'decimal': return 'decimal';
    case 'set': return `Set<${t.items ? renderParam(t.items, names) : 'String'}>`;
    case 'record': return `{ ${byName(t.fields).map(([k, f]) => `${k}${t.required.includes(k) ? '' : '?'}: ${renderParam(f, names)}`).join(', ')} }`;
    case 'entity': return t.entityType === undefined ? 'String' : names.get(t.entityType) ?? t.entityType;
    default: return 'String';
  }
}
const renderDecimal = (v: bigint): string => {
  const abs = v < 0n ? -v : v;
  const frac = (abs % 10000n).toString().padStart(4, '0').replace(/0{1,3}$/, '');
  return `${v < 0n ? '-' : ''}${abs / 10000n}.${frac}`;
};

/**
 * The value Cedar sees for a provider's final output, which must be a value
 * of the declared type exactly: the reference's `check_value`. A record is
 * closed, a required attribute is present, and `null` is an absent attribute.
 */
function toValue(set: ProviderSet, x: ProviderData, t: ParamType, path: string[], subject: string): Value {
  const mismatch = (problem: string): never => {
    throw new ProviderFailure(`nonconforming provider output: ${path.length ? `${subject}: \`${joinPath(path)}\` ${problem}` : `${subject} ${problem}`}`);
  };
  const kind = x === null ? 'no value' : typeof x === 'boolean' ? 'a Bool' : typeof x === 'bigint' || typeof x === 'number' ? 'a Long' : typeof x === 'string' ? 'a String'
    : Array.isArray(x) ? 'a set' : isDecimal(x as object) && t.paramType !== 'record' ? `the decimal text \`${renderDecimal((x as ProviderDecimal).v)}\`` : 'a record';
  const wrong = (): never => mismatch(`is ${kind}, but its declared type is \`${renderParam(t, set.names)}\``);
  switch (t.paramType) {
    case 'integer': case 'long': return typeof x === 'bigint' ? { k: 'long', v: x } : wrong();
    case 'bool': case 'boolean': return typeof x === 'boolean' ? x : wrong();
    case 'decimal': return isRecord(x) && isDecimal(x) ? { k: 'decimal', v: x.v } : wrong();
    case 'set': {
      if (!Array.isArray(x)) return wrong();
      const items: ParamType = t.items ?? { paramType: 'string', fields: new Map(), required: [] };
      return { k: 'set', items: x.map((item, i) => toValue(set, item as ProviderData, items, [...path, `[${i}]`], subject)) };
    }
    case 'record': {
      if (!isRecord(x)) return wrong();
      const fields = new Map<string, Value>();
      const record = x as { readonly [key: string]: ProviderData };
      for (const name of Object.keys(record).sort()) {
        const v = record[name]!;
        if (v === null) continue;
        const ft = t.fields.get(name) ?? mismatch(`has the attribute \`${name}\`, which its type \`${renderParam(t, set.names)}\` does not declare`);
        fields.set(name, toValue(set, v, ft, [...path, name], subject));
      }
      for (const [name] of byName(t.fields)) {
        if (t.required.includes(name) && !fields.has(name)) mismatch(`lacks the attribute \`${name}\`, which its type \`${renderParam(t, set.names)}\` requires`);
      }
      return { k: 'record', fields };
    }
    case 'entity': {
      // `checkEnums` ran first, so a string here is a member of the enum.
      const name = t.entityType ?? '';
      return typeof x === 'string' ? { k: 'entity', type: set.names.get(name) ?? name, id: x } : wrong();
    }
    default: return typeof x === 'string' ? x : wrong();
  }
}

type Stage = { ok: true; data: ProviderData } | { ok: false; error: string };
type Result = { ok: true; value: Value } | { ok: false; error: string; conformance: boolean };

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isThenable = (x: unknown): x is PromiseLike<unknown> => (typeof x === 'object' || typeof x === 'function') && x !== null && typeof (x as { then?: unknown }).then === 'function';

/**
 * The provider results of one decision. A call runs at most once per distinct
 * (provider, arguments, method chain prefix); results and failures are both
 * kept, so re-running the decision after a pending call settles asks nothing
 * twice. Nothing is kept across decisions.
 */
export class ProviderRun {
  private set: ProviderSet;
  private ev: Event;
  /** Whether a promise may be awaited (`processAsync`) or is a failure (`process`). */
  private mayWait: boolean;
  private stages = new Map<string, Stage>();
  private pending = new Map<string, Promise<void>>();
  private results = new Map<string, Result>();
  /** Failures of calls that evaluation reached, in the order reached. */
  failures: string[] = [];

  constructor(set: ProviderSet, ev: Event, mayWait: boolean) { this.set = set; this.ev = ev; this.mayWait = mayWait; }

  /** Run one stage (the provider, or one output method), or return what it already gave. */
  private stage(key: string, at: string, timeoutMs: number, info: { provider: string; method?: string }, invoke: (info: ProviderCallInfo) => unknown): Stage {
    const known = this.stages.get(key);
    if (known) return known;
    const waiting = this.pending.get(key);
    if (waiting) throw new ProviderSuspend(waiting);
    const settle = (s: Stage): Stage => { this.stages.set(key, s); this.pending.delete(key); return s; };
    const settleWith = (produce: () => unknown): Stage => {
      try { return settle({ ok: true, data: normalize(at, produce()) }); } catch (e) {
        return settle({ ok: false, error: e instanceof ProviderFailure ? e.message : `${at} failed: ${message(e)}` });
      }
    };
    const control = new AbortController();
    const started = performance.now();
    let out: unknown;
    try { out = invoke({ ...info, signal: control.signal, timeoutMs }); } catch (e) { return settleWith(() => { throw e; }); }
    if (!isThenable(out)) {
      // A synchronous call cannot be interrupted; one that overran its budget is discarded.
      const took = performance.now() - started;
      if (took > timeoutMs) { control.abort(); return settle({ ok: false, error: `${at} timed out (took ${Math.round(took)} ms; the limit is ${timeoutMs} ms)` }); }
      return settleWith(() => out);
    }
    const promise = Promise.resolve(out);
    if (!this.mayWait) {
      promise.catch(() => undefined);
      control.abort();
      return settle({ ok: false, error: `${at} is asynchronous, and \`process\` cannot wait for it; use \`processAsync\`` });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { control.abort(); reject(new ProviderFailure(`${at} timed out (the limit is ${timeoutMs} ms)`)); }, timeoutMs);
    });
    const done = Promise.race([promise, timeout]).then(
      (v) => { settleWith(() => v); },
      (e: unknown) => { settleWith(() => { throw e; }); },
    ).finally(() => clearTimeout(timer));
    this.pending.set(key, done);
    throw new ProviderSuspend(done);
  }

  /** The outcome of a call: its value, or why it has none. Throws `ProviderSuspend` while a stage is pending. */
  outcome(call: ProviderCall): Result {
    const { set, ev } = this;
    const name = call.name;
    const args = call.args.map((a) => resolveArg(a, ev));
    let key = `${name}(${args.map(encode).join(',')})`;
    const full = `${key}${call.methods.map((m) => `.${m.name}(${m.args.map((a) => encode(resolveArg(a, ev))).join(',')})`).join('')}`;
    const cached = this.results.get(full);
    if (cached) return cached;
    const finish = (r: Result): Result => { this.results.set(full, r); return r; };
    const failed = (error: string, conformance = false): Result => finish({ ok: false, error, conformance });

    const decl = set.decls.providers.get(name);
    const impl = set.implementations.get(name);
    if (!decl) return failed(`provider \`${name}\` was not declared (no entry in the providers declarations), so it has no implementation to evaluate`);
    if (!impl) return failed(`provider \`${name}\` has no implementation; cannot evaluate it`);
    const timeoutMs = impl.timeoutMs ?? set.timeoutMs;
    try {
      const data = args.map((a, i) => toData(name, a, decl.argumentTypes[i]));
      let current = this.stage(key, `provider \`${name}\``, timeoutMs, { provider: name }, (info) => impl.evaluate(Object.freeze(data), info));
      let type: ParamType | undefined = decl.outputType;
      let at = '';
      for (const m of call.methods) {
        if (!current.ok) break;
        const margs = m.args.map((a) => resolveArg(a, ev));
        const mdecl = decl.methods.get(m.name);
        const f = impl.methods && Object.hasOwn(impl.methods, m.name) ? impl.methods[m.name] : undefined;
        if (!f) return failed(`provider \`${name}\`: method \`${m.name}\` has no implementation; cannot evaluate it`);
        if (type) checkEnums(set, name, current.data, type, at);
        const input = current.data;
        const mdata = margs.map((a, i) => toData(name, a, mdecl?.argumentTypes[i]));
        key += `.${m.name}(${margs.map(encode).join(',')})`;
        current = this.stage(key, `provider \`${name}\`: method \`${m.name}\``, timeoutMs, { provider: name, method: m.name }, (info) => f(input, Object.freeze(mdata), info));
        type = mdecl?.outputType;
        at = `.${m.name}()`;
      }
      if (!current.ok) return failed(current.error);
      if (!type) return failed(`nonconforming provider output: \`${name}\` has no declared output type, so its output cannot be checked`, true);
      checkEnums(set, name, current.data, type, '');
      try { return finish({ ok: true, value: toValue(set, current.data, type, [], `the output of \`${name}\``) }); } catch (e) {
        if (e instanceof ProviderFailure) return failed(e.message, true);
        throw e;
      }
    } catch (e) {
      if (e instanceof ProviderFailure) return failed(e.message);
      throw e;
    }
  }

  /** The value of a call that evaluation reached. A failure is recorded, and is an error of the policy reading it. */
  value(call: ProviderCall): Value {
    const r = this.outcome(call);
    if (r.ok) return r.value;
    if (!this.failures.includes(r.error)) this.failures.push(r.error);
    throw new ProviderFailure(r.error);
  }

  /**
   * Run every call of the policy set, as the reference does for each decision.
   * Returns the failure that denies the request, if any: a call that failed,
   * before an output that does not have its declared type.
   */
  all(): string | undefined {
    const pending: Promise<void>[] = [];
    const results: Result[] = [];
    for (const { call } of this.set.sites) {
      try {
        const r = this.outcome(call);
        results.push(r);
        // Without waiting, the first failure already decides; later calls are not made.
        if (!r.ok && !r.conformance && !this.mayWait) return r.error;
      } catch (e) {
        if (!(e instanceof ProviderSuspend)) throw e;
        pending.push(e.pending);
      }
    }
    if (pending.length) throw new ProviderSuspend(Promise.all(pending).then(() => undefined));
    const bad = results.find((r) => !r.ok && !r.conformance) ?? results.find((r) => !r.ok);
    return bad && !bad.ok ? bad.error : undefined;
  }
}
