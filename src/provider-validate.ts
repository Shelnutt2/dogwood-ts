/**
 * Static checks of information-provider calls, following the reference's
 * provider validator (`extension/provider/validate.rs`) check for check and
 * in its words, plus the part of Cedar's type checking that concerns a
 * provider's value (the reference leaves that part to Cedar's validator).
 */
import type { EntityScope, Expr, Policy, ProviderArgExpr, ProviderCall } from './ast.ts';
import { DogwoodError } from './lexer.ts';
import { CEDAR_METHODS, actionNamespace, escapeDebug, fallbackWarnings, joinPath, referencedEntityTypes, type MethodDecl, type ParamType, type ProviderDecl, type ProviderSet } from './providers.ts';
import { resolve, type ActionDecl, type Schema, type Type } from './schema.ts';
import { uid, type Value } from './values.ts';

const fail = (m: string): never => { throw new DogwoodError(m); };

/** A Cedar type, as far as provider checks need one. */
export type CType =
  | { k: 'Bool' | 'Long' | 'String' | 'decimal' }
  | { k: 'ext'; name: string }
  | { k: 'set'; of: CType | null }
  | { k: 'record'; attrs: Map<string, { type: CType | null; required: boolean }> }
  | { k: 'entity'; name: string };

/** The Cedar type a declaration gives a value. `names` maps a provider enum to its exported name. */
export function paramCType(t: ParamType, names: Map<string, string>): CType {
  switch (t.paramType) {
    case 'integer': case 'long': return { k: 'Long' };
    case 'bool': case 'boolean': return { k: 'Bool' };
    case 'decimal': return { k: 'decimal' };
    case 'set': return { k: 'set', of: t.items ? paramCType(t.items, names) : { k: 'String' } };
    case 'record': return { k: 'record', attrs: new Map([...t.fields].map(([name, f]) => [name, { type: paramCType(f, names), required: t.required.includes(name) }])) };
    case 'entity': return t.entityType === undefined ? { k: 'String' } : { k: 'entity', name: names.get(t.entityType) ?? t.entityType };
    // The reference's deprecated fallback: an unknown kind is a String.
    default: return { k: 'String' };
  }
}
/** The Cedar type of a schema type; null where it names something the schema does not declare. */
function schemaCType(schema: Schema, t: Type): CType | null {
  const r = resolve(schema, t);
  switch (r.k) {
    case 'prim': return r.name === 'Long' || r.name === 'String' || r.name === 'Bool' || r.name === 'decimal' ? { k: r.name } : { k: 'ext', name: r.name };
    case 'set': return { k: 'set', of: schemaCType(schema, r.of) };
    case 'record': return { k: 'record', attrs: new Map([...r.attrs].map(([name, a]) => [name, { type: schemaCType(schema, a.type), required: !a.optional }])) };
    case 'ref': {
      const q = r.ns && schema.entities.has(`${r.ns}::${r.name}`) ? `${r.ns}::${r.name}` : r.name;
      return schema.entities.has(q) ? { k: 'entity', name: q } : null;
    }
  }
}
function same(a: CType | null, b: CType | null): boolean {
  if (!a || !b || a.k !== b.k) return false;
  switch (a.k) {
    case 'ext': return a.name === (b as typeof a).name;
    case 'entity': return a.name === (b as typeof a).name;
    case 'set': return same(a.of, (b as typeof a).of);
    case 'record': {
      const other = (b as typeof a).attrs;
      return a.attrs.size === other.size && [...a.attrs].every(([k, x]) => { const y = other.get(k); return y !== undefined && x.required === y.required && same(x.type, y.type); });
    }
    default: return true;
  }
}
const sorted = <T>(m: Map<string, T>): [string, T][] => [...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
/** A type in full, as the reference's `CType::render`. */
function render(t: CType | null): string {
  if (!t) return 'any value';
  switch (t.k) {
    case 'ext': return t.name;
    case 'set': return `Set<${render(t.of)}>`;
    case 'record': return `{ ${sorted(t.attrs).map(([k, a]) => `${k}${a.required ? '' : '?'}: ${render(a.type)}`).join(', ')} }`;
    case 'entity': return t.name;
    default: return t.k;
  }
}
/** A type in short, as the reference's `display_ctype`. */
function display(t: CType | null): string {
  if (!t) return 'any value';
  return t.k === 'entity' ? `entity:${t.name}` : t.k === 'set' ? `Set<${display(t.of)}>` : t.k === 'record' ? 'record' : render(t);
}
/** A type as the reference's temporal projection names it (used for one message). */
function rich(t: CType | null): string {
  if (!t) return 'never';
  switch (t.k) {
    case 'Long': return 'int';
    case 'String': return 'string';
    case 'Bool': return 'boolean';
    case 'decimal': return 'decimal';
    case 'ext': return t.name;
    case 'set': return t.of ? `array<${rich(t.of)}>` : 'array';
    case 'record': return 'object';
    case 'entity': return `entity:${t.name}`;
  }
}
const displayParam = (t: ParamType): string => (t.paramType === 'entity' && t.entityType !== undefined ? t.entityType : t.paramType);

function renderArg(a: ProviderArgExpr): string {
  switch (a.a) {
    case 'path': return joinPath([a.root, ...a.path]);
    case 'set': return `[${a.items.map(renderArg).join(', ')}]`;
    case 'lit': {
      const v = a.v;
      if (typeof v === 'string') return `"${escapeDebug(v, false)}"`;
      if (typeof v === 'boolean') return String(v);
      if (typeof v === 'object' && v.k === 'long') return String(v.v);
      return 'decimal(…)';
    }
  }
}
/** The kind of a literal argument, in the declarations' vocabulary; null for a path. */
function literalKind(a: ProviderArgExpr): string | null {
  if (a.a === 'path') return null;
  if (a.a === 'set') return 'set';
  return typeof a.v === 'string' ? 'string' : typeof a.v === 'boolean' ? 'bool' : typeof a.v === 'object' && a.v.k === 'long' ? 'integer' : 'decimal';
}
const accepts = (declared: string, actual: string): boolean =>
  actual === 'integer' ? declared === 'integer' || declared === 'long' : actual === 'bool' ? declared === 'bool' || declared === 'boolean' : declared === actual;

/** `<rule>__temporal_<n>` and `providers`: names the reference reserves in a context, so no path resolves through one. */
const isHoistedName = (name: string): boolean => name === 'providers' || /__temporal_\d+$/.test(name);

type Narrow = { is?: string; uid?: string; membership?: boolean };
const narrowing = (s: EntityScope): Narrow => (s.is ? { is: s.is } : s.target ? { uid: s.target.type, membership: s.op === 'in' } : {});

interface Env { action: string; decl: ActionDecl; principal: string; resource: string }

/** What a policy's scope says about the requests it can decide, against the schema. */
class Scope {
  private schema: Schema;
  private principal: Narrow;
  private resource: Narrow;
  /** The actions the policy applies to, as the reference's `scope_target_actions` lists them. */
  readonly actions: [string, ActionDecl][];

  constructor(schema: Schema, p: Policy) {
    this.schema = schema;
    this.principal = narrowing(p.principal);
    this.resource = narrowing(p.resource);
    const ids = new Set<string>();
    if (p.action.op === 'any') for (const id of schema.actions.keys()) ids.add(id);
    else {
      const todo = p.action.targets.map(uid);
      while (todo.length) {
        const id = todo.pop()!;
        if (ids.has(id)) continue;
        ids.add(id);
        // `in` reaches the members of a group too.
        if (p.action.op === 'in') for (const [child, d] of schema.actions) if (d.parents.includes(id)) todo.push(child);
      }
    }
    const key = (id: string): [string, string] => [actionNamespace(id), id];
    this.actions = [...ids]
      .filter((id) => schema.actions.has(id))
      .map((id): [string, ActionDecl] => [id, schema.actions.get(id)!])
      // A pure action group receives no request.
      .filter(([, d]) => d.principals.length > 0 && d.resources.length > 0)
      .sort(([a], [b]) => { const [x, y] = [key(a), key(b)]; return x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0; });
  }

  private ancestors(type: string, seen = new Set<string>()): Set<string> {
    for (const p of this.schema.shapes.get(type)?.parents ?? []) if (!seen.has(p)) { seen.add(p); this.ancestors(p, seen); }
    return seen;
  }
  private admits(n: Narrow, type: string): boolean {
    if (n.is !== undefined) return type === n.is;
    if (n.uid === undefined) return true;
    return type === n.uid || (n.membership === true && this.ancestors(type).has(n.uid));
  }
  types(root: 'principal' | 'resource', d: ActionDecl): string[] {
    const n = root === 'principal' ? this.principal : this.resource;
    return [...(root === 'principal' ? d.principals : d.resources)].sort().filter((t) => this.admits(n, t));
  }
  /** Whether any request of this action gets past the policy's principal and resource scope. */
  reachable(d: ActionDecl): boolean { return this.types('principal', d).length > 0 && this.types('resource', d).length > 0; }
  /** One entry per (action, principal type, resource type) the policy can decide. */
  envs(): Env[] {
    return this.actions.flatMap(([action, decl]) => this.types('principal', decl).flatMap((principal) => this.types('resource', decl).map((resource) => ({ action, decl, principal, resource }))));
  }

  /** The type at `path` inside a record type, or which segment does not resolve. */
  private descend(t: Type | undefined, path: string[]): { type: Type } | { missing: string } | { nonRecord: string } {
    for (const seg of path) {
      const r: Type | undefined = t && resolve(this.schema, t);
      if (r?.k !== 'record') return { nonRecord: seg };
      const next = r.attrs.get(seg);
      if (!next) return { missing: seg };
      t = next.type;
    }
    return t ? { type: t } : { missing: path.at(-1) ?? '' };
  }
  contextType(d: ActionDecl, path: string[]): CType | null | undefined {
    if (!path.length || isHoistedName(path[0]!) || !d.context) return undefined;
    const r = this.descend(d.context, path);
    return 'type' in r ? schemaCType(this.schema, r.type) : undefined;
  }
  /** Why `path` does not resolve on the entity type `type`, or its type there. */
  attribute(type: string, path: string[]): { type: Type } | { missing: string } | { nonRecord: string } | { unknown: true } {
    const shape = this.schema.shapes.get(type);
    if (!shape) return this.schema.enums.has(type) ? { missing: path[0]! } : { unknown: true };
    const first = shape.attrs && resolve(this.schema, shape.attrs);
    const attr = first?.k === 'record' ? first.attrs.get(path[0]!) : undefined;
    if (!attr) return { missing: path[0]! };
    return this.descend(attr.type, path.slice(1));
  }
  attributeType(type: string, path: string[]): CType | null | undefined {
    const r = this.attribute(type, path);
    return 'type' in r ? schemaCType(this.schema, r.type) : undefined;
  }
  /** The reference's `resolve_scope_path`, for the entity types `root` can have under this action. */
  scopePath(root: 'principal' | 'resource', d: ActionDecl, path: string[]): { missing: string } | { nonRecord: string } | { ambiguous: string[] } | null {
    const failures: ({ missing: string } | { nonRecord: string })[] = [];
    const types: (CType | null)[] = [];
    for (const type of this.types(root, d)) {
      const r = this.attribute(type, path);
      if ('unknown' in r) return null;
      if ('type' in r) types.push(schemaCType(this.schema, r.type));
      else failures.push(r);
    }
    if (failures.length) return failures[0]!;
    const distinct = [...new Set(types.map(rich))].sort();
    return distinct.length > 1 ? { ambiguous: distinct } : null;
  }
}

const actionDisplay = (id: string): string => {
  const cut = id.indexOf('::"');
  return `${id.slice(0, cut)}::"${escapeDebug(JSON.parse(id.slice(cut + 2)) as string)}"`;
};

/**
 * Check every provider call of the policy set. Throws on the first problem;
 * returns the warnings (declared types the reference only tolerates).
 */
export function validateProviders(policies: Policy[], set: ProviderSet, schema: Schema): string[] {
  const warnings = new Set<string>();
  const scopes = new Map<number, Scope>();
  for (const { policy, call } of set.sites) {
    const key = call.name;
    const decl = set.decls.providers.get(key) ?? fail(`provider \`${key}\` is not present in the provider declarations`);
    const chain = call.methods.map((m) => m.name);
    for (const w of fallbackWarnings(key, decl, chain)) warnings.add(w);

    // Every entity type the call's types name is an enum the schema knows.
    for (const name of referencedEntityTypes(decl, chain)) {
      const inSchema = set.names.get(name) ?? name;
      if (!schema.entities.has(inSchema)) fail(`provider \`${key}\`: entityType \`${name}\` is not declared in the policy schema or the provider declarations' \`entityTypes\``);
      if (!schema.enums.has(inSchema)) fail(`provider \`${key}\`: entityType \`${name}\` is not an enum entity type; provider values may only be enum entities`);
    }

    if (decl.argumentTypes.length !== call.args.length) fail(`provider \`${key}\` expects ${decl.argumentTypes.length} argument(s) but got ${call.args.length}`);
    call.args.forEach((arg, i) => {
      const actual = literalKind(arg), param = decl.argumentTypes[i]!;
      if (actual && !accepts(param.paramType, actual)) fail(`provider \`${key}\`: argument of type \`${actual}\` does not match the declared \`${displayParam(param)}\``);
    });

    const p = policies[policy]!;
    const scope = scopes.get(policy) ?? new Scope(schema, p);
    scopes.set(policy, scope);
    const lists = [call.args, ...call.methods.map((m) => m.args)];
    for (const args of lists) for (const arg of args) checkPaths(key, arg, scope);

    const envs = scope.envs();
    call.args.forEach((arg, i) => checkArgType(key, arg, decl.argumentTypes[i]!, true, scope, envs, set.names));
    for (const m of call.methods) {
      const mdecl = decl.methods.get(m.name);
      if (mdecl) m.args.forEach((arg, i) => { const t = mdecl.argumentTypes[i]; if (t) checkArgType(key, arg, t, true, scope, envs, set.names); });
    }
    checkChain(key, call, decl, set.names);
  }
  policies.forEach((p, i) => { if (set.sites.some((s) => s.policy === i)) for (const c of p.conditions) checkTypes(c.expr, set, schema); });
  return [...warnings];
}

/** A path argument must exist on every action, and every principal or resource type, the policy can decide. */
function checkPaths(key: string, arg: ProviderArgExpr, scope: Scope): void {
  if (arg.a === 'set') { for (const item of arg.items) checkPaths(key, item, scope); return; }
  if (arg.a !== 'path') return;
  if (!arg.path.length) {
    if (arg.root === 'context') fail(`provider \`${key}\`: argument \`context\` is the whole request context, which is not an argument; pass one of its attributes`);
    return;
  }
  for (const [action, d] of scope.actions) {
    if (!scope.reachable(d)) continue;
    if (arg.root === 'context') {
      if (scope.contextType(d, arg.path) === undefined) fail(`provider \`${key}\`: argument \`${joinPath(['context', ...arg.path])}\` is not present in the context of action \`${actionDisplay(action)}\``);
    } else {
      const r = scope.scopePath(arg.root, d, arg.path);
      const segment = !r ? undefined : 'missing' in r ? r.missing : 'nonRecord' in r ? r.nonRecord : undefined;
      if (segment !== undefined) fail(`provider \`${key}\`: argument \`${joinPath([arg.root, ...arg.path])}\` is not present on the \`${arg.root}\` of action \`${actionDisplay(action)}\` (no attribute \`${segment}\`)`);
    }
  }
}

function argType(arg: ProviderArgExpr, env: Env, scope: Scope): CType | null | undefined {
  switch (arg.a) {
    case 'set': return undefined;
    case 'lit': return typeof arg.v === 'string' ? { k: 'String' } : typeof arg.v === 'boolean' ? { k: 'Bool' } : typeof arg.v === 'object' && arg.v.k === 'long' ? { k: 'Long' } : { k: 'decimal' };
    case 'path': {
      if (arg.root === 'context') return scope.contextType(env.decl, arg.path);
      const type = env[arg.root];
      return arg.path.length ? scope.attributeType(type, arg.path) : { k: 'entity', name: type };
    }
  }
}

/** An argument has its declared Cedar type exactly, in every request environment the policy decides. */
function checkArgType(key: string, arg: ProviderArgExpr, declared: ParamType, top: boolean, scope: Scope, envs: Env[], names: Map<string, string>): void {
  const want = paramCType(declared, names);
  const report = (shown: string, env: Env): never => {
    let wanted = want.k === 'set' ? display(want) : displayParam(declared);
    if (shown === wanted) { const t = argType(arg, env, scope); shown = t === undefined ? shown : render(t); wanted = render(want); }
    const root = arg.a === 'path' ? arg.root : undefined;
    const when = root === 'principal' || root === 'resource' ? ` when the ${root} is a \`${env[root]}\`` : '';
    return fail(`provider \`${key}\`: argument \`${renderArg(arg)}\` has type \`${shown}\` on action \`${actionDisplay(env.action)}\`${when} but the provider declares argument type \`${wanted}\``);
  };
  if (arg.a === 'set') {
    if (want.k === 'set') {
      const element: ParamType = declared.items ?? { paramType: 'string', fields: new Map(), required: [] };
      for (const item of arg.items) checkArgType(key, item, element, false, scope, envs, names);
    } else if (!top && envs[0]) report('Set', envs[0]);
    return;
  }
  // A top-level literal was checked by kind; the whole context is not an argument.
  if (top && arg.a !== 'path') return;
  if (arg.a === 'path' && arg.root === 'context' && !arg.path.length) return;
  if (arg.a === 'path' && arg.root !== 'context' && arg.path.length) {
    for (const env of envs) {
      const r = scope.scopePath(arg.root, env.decl, arg.path);
      if (r && 'ambiguous' in r) {
        fail(`provider \`${key}\`: argument \`${joinPath([arg.root, ...arg.path])}\` has a different type on each \`${arg.root}\` type the rule admits (\`${r.ambiguous.join('`, `')}\`), so it cannot match the declared argument type \`${displayParam(declared)}\``);
      }
    }
  }
  for (const env of envs) {
    const t = argType(arg, env, scope);
    // A path that does not resolve was reported by the existence check.
    if (t !== undefined && !same(t, want)) report(display(t), env);
  }
}

/** Each output method is declared, takes the value the stage before it produces, and gets the declared arguments. */
function checkChain(key: string, call: ProviderCall, decl: ProviderDecl, names: Map<string, string>): void {
  let pipeline = decl.outputType;
  for (const m of call.methods) {
    if (CEDAR_METHODS.has(m.name)) fail(`provider \`${key}\`: method \`${m.name}\` collides with a built-in Cedar extension method; rename the declared method`);
    const mdecl: MethodDecl = decl.methods.get(m.name) ?? fail(
      `provider \`${key}\`: method \`${m.name}\` is not declared (${decl.methods.size ? `declared methods on \`${key}\` are: ${[...decl.methods.keys()].sort().join(', ')}` : `provider \`${key}\` declares no methods`})`);
    if (mdecl.inputType && !same(paramCType(mdecl.inputType, names), paramCType(pipeline, names))) {
      fail(`provider \`${key}\`: method \`${m.name}\` expects an input of type \`${displayParam(mdecl.inputType)}\` but the preceding stage produces \`${displayParam(pipeline)}\``);
    }
    if (mdecl.argumentTypes.length !== m.args.length) fail(`provider \`${key}\`: method \`${m.name}\` expects ${mdecl.argumentTypes.length} argument(s) but got ${m.args.length}`);
    m.args.forEach((arg, i) => {
      const actual = literalKind(arg), param = mdecl.argumentTypes[i]!;
      if (actual && !accepts(param.paramType, actual)) fail(`provider \`${key}\`: method \`${m.name}\` argument of type \`${actual}\` does not match the declared \`${displayParam(param)}\``);
    });
    pipeline = mdecl.outputType;
  }
}

/** The declared type of a call's value: its last output method's, or the provider's. Null if undeclared. */
export function providerOutputType(call: ProviderCall, set: ProviderSet): CType | null {
  const decl = set.decls.providers.get(call.name);
  const last = call.methods.at(-1);
  const t = last ? decl?.methods.get(last.name)?.outputType : decl?.outputType;
  return t ? paramCType(t, set.names) : null;
}

// ---------------------------------------------------------------- typing a provider's value in Cedar

/** The static type of an expression, and whether a provider's value flows into it. */
interface Typed { type: CType | null; provided: string | null }
const UNKNOWN: Typed = { type: null, provided: null };

/**
 * Cedar's type rules, applied where a provider's value is an operand: its
 * projections must be declared attributes, and it must have the type each
 * operator takes. Expressions no provider value flows into are not judged.
 */
function checkTypes(root: Expr, set: ProviderSet, schema: Schema): void {
  // An exported enum is shown under the name the declarations give it.
  const declared = new Map([...set.names].map(([d, e]) => [e, d]));
  const show = (t: CType | null): string => (t?.k === 'entity' ? declared.get(t.name) ?? t.name : t?.k === 'record' ? `{${sorted(t.attrs).map(([k, a]) => `${k}${a.required ? '' : '?'}: ${show(a.type)},`).join(' ')}}` : t?.k === 'set' ? `Set<${show(t.of)}>` : render(t));
  const literal = (v: Value): CType | null => {
    if (typeof v === 'string') return { k: 'String' };
    if (typeof v === 'boolean') return { k: 'Bool' };
    switch (v.k) {
      case 'long': return { k: 'Long' };
      case 'decimal': return { k: 'decimal' };
      case 'datetime': case 'duration': return { k: 'ext', name: v.k };
      case 'ip': return { k: 'ext', name: 'ipaddr' };
      case 'entity': {
        const shown = declared.get(v.type) ?? v.type;
        const isAction = schema.actions.has(uid(v));
        if (!schema.entities.has(v.type) && !isAction) fail(`unrecognized entity type \`${shown}\``);
        const ids = schema.enums.get(v.type);
        if (ids && !ids.includes(v.id)) fail(`entity \`${shown}::"${escapeDebug(v.id)}"\` is of an enumerated entity type, but \`"${escapeDebug(v.id)}"\` is not declared as a valid eid`);
        return { k: 'entity', name: v.type };
      }
      default: return null;
    }
  };
  /** Could a value have both types? Cedar requires this of the operands of `==`. */
  const compatible = (a: CType | null, b: CType | null): boolean => {
    if (!a || !b) return true;
    if (a.k !== b.k) return false;
    // Two entities can always be compared, whatever their types: Cedar types that `==` as false, not as an error.
    if (a.k === 'entity') return true;
    if (a.k === 'set') return compatible(a.of, (b as typeof a).of);
    if (a.k === 'record') { const o = (b as typeof a).attrs; return a.attrs.size === o.size && [...a.attrs].every(([k, x]) => o.has(k) && compatible(x.type, o.get(k)!.type)); }
    return same(a, b);
  };
  // Cedar names the two types in its own order of types, not in the order written.
  const rank = (t: CType | null): number => (!t ? 9 : t.k === 'Bool' ? 0 : t.k === 'Long' ? 1 : t.k === 'String' ? 2 : t.k === 'set' ? 3 : t.k === 'entity' || t.k === 'record' ? 4 : 5);
  const clash = (provided: string, a: CType | null, b: CType | null): never => {
    const [x, y] = rank(a) <= rank(b) ? [a, b] : [b, a];
    return fail(`provider \`${provided}\`: the types ${show(x)} and ${show(y)} are not compatible`);
  };
  const expect = (x: Typed, ok: (t: CType) => boolean, wanted: string): void => {
    if (x.provided && x.type && !ok(x.type)) fail(`provider \`${x.provided}\`: unexpected type: expected ${wanted} but saw ${show(x.type)}`);
  };
  const isBool = (t: CType) => t.k === 'Bool';
  const go = (e: Expr): Typed => {
    switch (e.t) {
      case 'lit': return { type: literal(e.v), provided: null };
      case 'provider': return { type: providerOutputType(e.call, set), provided: e.call.name };
      case 'attr': {
        const o = go(e.e);
        if (!o.provided || !o.type) return UNKNOWN;
        if (o.type.k !== 'record') return fail(`provider \`${o.provided}\`: attribute \`${e.name}\` is read from a value of type ${show(o.type)}, which has no attributes`);
        const a = o.type.attrs.get(e.name) ?? fail(`provider \`${o.provided}\`: attribute \`${e.name}\` is not declared on its output type ${show(o.type)}`);
        return { type: a.type, provided: o.provided };
      }
      case 'has': {
        const o = go(e.e);
        expect(o, (t) => t.k === 'record' || t.k === 'entity', 'an entity or a record');
        return { type: { k: 'Bool' }, provided: o.provided };
      }
      case 'like': { const o = go(e.e); expect(o, (t) => t.k === 'String', 'String'); return { type: { k: 'Bool' }, provided: o.provided }; }
      case 'is': {
        const o = go(e.e), within = e.in ? go(e.in) : UNKNOWN;
        expect(o, (t) => t.k === 'entity', 'an entity');
        expect(within, (t) => t.k === 'entity' || (t.k === 'set' && (!t.of || t.of.k === 'entity')), 'an entity or a set of entities');
        return { type: { k: 'Bool' }, provided: o.provided ?? within.provided };
      }
      case 'not': { const o = go(e.e); expect(o, isBool, 'Bool'); return { type: { k: 'Bool' }, provided: o.provided }; }
      case 'neg': { const o = go(e.e); expect(o, (t) => t.k === 'Long', 'Long'); return { type: { k: 'Long' }, provided: o.provided }; }
      case 'or': case 'and': {
        const l = go(e.l), r = go(e.r);
        expect(l, isBool, 'Bool'); expect(r, isBool, 'Bool');
        return { type: { k: 'Bool' }, provided: l.provided ?? r.provided };
      }
      case 'if': {
        const c = go(e.c), a = go(e.a), b = go(e.b);
        expect(c, isBool, 'Bool');
        const provided = a.provided ?? b.provided;
        if (provided && !compatible(a.type, b.type)) clash(provided, a.type, b.type);
        return { type: a.type ?? b.type, provided };
      }
      case 'set': {
        const items = e.items.map(go);
        const provided = items.find((x) => x.provided)?.provided ?? null;
        const first = items.find((x) => x.type)?.type ?? null;
        if (provided) for (const x of items) if (!compatible(first, x.type)) clash(provided, first, x.type);
        return { type: { k: 'set', of: items.length && items.every((x) => x.type) ? first : null }, provided };
      }
      case 'record': {
        const fields = e.fields.map(([k, v]) => [k, go(v)] as const);
        return { type: { k: 'record', attrs: new Map(fields.map(([k, x]) => [k, { type: x.type, required: true }])) }, provided: fields.find(([, x]) => x.provided)?.[1].provided ?? null };
      }
      case 'bin': {
        const l = go(e.l), r = go(e.r);
        const provided = l.provided ?? r.provided;
        if (e.op === '==' || e.op === '!=') {
          if (provided && !compatible(l.type, r.type)) clash(provided, l.type, r.type);
          return { type: { k: 'Bool' }, provided };
        }
        if (e.op === 'in') {
          expect(l, (t) => t.k === 'entity', 'an entity');
          expect(r, (t) => t.k === 'entity' || (t.k === 'set' && (!t.of || t.of.k === 'entity')), 'an entity or a set of entities');
          return { type: { k: 'Bool' }, provided };
        }
        if (e.op === '+' || e.op === '-' || e.op === '*') {
          expect(l, (t) => t.k === 'Long', 'Long'); expect(r, (t) => t.k === 'Long', 'Long');
          return { type: { k: 'Long' }, provided };
        }
        const ordered = (t: CType) => t.k === 'Long' || (t.k === 'ext' && (t.name === 'datetime' || t.name === 'duration'));
        expect(l, ordered, 'datetime, or duration, or Long'); expect(r, ordered, 'datetime, or duration, or Long');
        if (provided && l.type && r.type && !same(l.type, r.type)) clash(provided, l.type, r.type);
        return { type: { k: 'Bool' }, provided };
      }
      case 'method': {
        const o = go(e.e), args = e.args.map(go);
        const provided = o.provided ?? args.find((x) => x.provided)?.provided ?? null;
        const a = args[0] ?? UNKNOWN;
        const isSet = (t: CType) => t.k === 'set', isDec = (t: CType) => t.k === 'decimal';
        const isExt = (name: string) => (t: CType) => t.k === 'ext' && t.name === name;
        switch (e.name) {
          case 'contains':
            expect(o, isSet, 'Set<__cedar::internal::Any>');
            if (provided && o.type?.k === 'set' && !compatible(o.type.of, a.type)) clash(provided, o.type.of, a.type);
            return { type: { k: 'Bool' }, provided };
          case 'containsAll': case 'containsAny':
            expect(o, isSet, 'Set<__cedar::internal::Any>'); expect(a, isSet, 'Set<__cedar::internal::Any>');
            if (provided && !compatible(o.type, a.type)) clash(provided, o.type, a.type);
            return { type: { k: 'Bool' }, provided };
          case 'isEmpty': expect(o, isSet, 'Set<__cedar::internal::Any>'); return { type: { k: 'Bool' }, provided };
          case 'lessThan': case 'lessThanOrEqual': case 'greaterThan': case 'greaterThanOrEqual':
            expect(o, isDec, 'decimal'); expect(a, isDec, 'decimal');
            return { type: { k: 'Bool' }, provided };
          case 'hasTag': case 'getTag':
            // A provider's entity is an enum value, and an enum has no tags.
            if (o.provided && o.type) fail(`provider \`${o.provided}\`: \`${e.name}\` is read from a value of type ${show(o.type)}, which has no tags`);
            expect(a, (t) => t.k === 'String', 'String');
            return { type: e.name === 'hasTag' ? { k: 'Bool' } : null, provided };
          case 'isIpv4': case 'isIpv6': case 'isLoopback': case 'isMulticast':
            expect(o, isExt('ipaddr'), 'ipaddr'); return { type: { k: 'Bool' }, provided };
          case 'isInRange': expect(o, isExt('ipaddr'), 'ipaddr'); expect(a, isExt('ipaddr'), 'ipaddr'); return { type: { k: 'Bool' }, provided };
          case 'offset': expect(o, isExt('datetime'), 'datetime'); expect(a, isExt('duration'), 'duration'); return { type: { k: 'ext', name: 'datetime' }, provided };
          case 'durationSince': expect(o, isExt('datetime'), 'datetime'); expect(a, isExt('datetime'), 'datetime'); return { type: { k: 'ext', name: 'duration' }, provided };
          case 'toDate': expect(o, isExt('datetime'), 'datetime'); return { type: { k: 'ext', name: 'datetime' }, provided };
          case 'toTime': expect(o, isExt('datetime'), 'datetime'); return { type: { k: 'ext', name: 'duration' }, provided };
          case 'toMilliseconds': case 'toSeconds': case 'toMinutes': case 'toHours': case 'toDays':
            expect(o, isExt('duration'), 'duration'); return { type: { k: 'Long' }, provided };
          default: return UNKNOWN;
        }
      }
      case 'ext': {
        const a = e.args.map(go)[0] ?? UNKNOWN;
        expect(a, (t) => t.k === 'String', 'String');
        return { type: e.name === 'decimal' ? { k: 'decimal' } : { k: 'ext', name: e.name === 'ip' ? 'ipaddr' : e.name }, provided: a.provided };
      }
      case 'call': case 'pcall': e.args.forEach(go); return UNKNOWN;
      default: return UNKNOWN;
    }
  };
  const top = go(root);
  if (top.provided && top.type && top.type.k !== 'Bool') fail(`provider \`${top.provided}\`: unexpected type: expected Bool but saw ${show(top.type)}`);
}
